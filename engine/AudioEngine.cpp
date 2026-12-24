#include "AudioEngine.h"

#include <algorithm>
#include <cmath>
#include <numeric>
#include <mutex>
#include <thread>
#include <utility>

namespace seeing_sounds
{
namespace
{
// Longest file we'll load as one clip, to keep a stray 3-hour podcast from eating RAM.
constexpr double maxClipSeconds = 30.0 * 60.0;

void storeMax(std::atomic<float>& target, float value) noexcept
{
    auto current = target.load(std::memory_order_relaxed);
    while (value > current && !target.compare_exchange_weak(current, value, std::memory_order_relaxed)) {}
}

// Balance pan: centre leaves both sides at unity, so a centred track nulls exactly
// against its source. Hard left silences the right side, and the other way round.
void panGains(float pan, float& left, float& right) noexcept
{
    pan = juce::jlimit(-1.0f, 1.0f, pan);
    left = juce::jmin(1.0f, 1.0f - pan);
    right = juce::jmin(1.0f, 1.0f + pan);
}

// Offline band-limited resampler: a Kaiser-windowed sinc, normalised per output
// sample so the level is exact. Going down in rate, the cutoff drops with it, so
// nothing above the new Nyquist folds back as aliasing. Output sample j sits at input
// position j * inRate / outRate, with no added delay.
//
// Speed: for the usual rates (44.1k, 48k, 88.2k, 96k...) the pattern of filter
// positions repeats, so every set of taps is worked out once up front ("polyphase")
// and each output sample is one short dot product. The song is split across the
// CPU cores.
class Resampler
{
public:
    Resampler(double inRate, double outRate)
        : ratio(inRate / outRate),
          cutoff(0.5 * juce::jmin(1.0, outRate / inRate) * 0.96),   // cycles per input sample
          halfWidth(zeroCrossings / (2.0 * cutoff)),                  // in input samples
          reach(static_cast<int>(std::ceil(halfWidth)) + 1),
          tapCount(2 * reach)
    {
        const auto size = static_cast<size_t>(std::ceil(halfWidth * tableResolution)) + 2;
        table.resize(size);
        const auto beta = 9.0;   // about -90 dB stop band
        const auto norm = besselI0(beta);
        for (size_t i = 0; i < size; ++i)
        {
            const auto d = static_cast<double>(i) / tableResolution;
            const auto x = d / halfWidth;
            const auto window = x >= 1.0 ? 0.0 : besselI0(beta * std::sqrt(1.0 - x * x)) / norm;
            const auto arg = 2.0 * cutoff * d;
            const auto sinc = i == 0 ? 1.0 : std::sin(juce::MathConstants<double>::pi * arg) / (juce::MathConstants<double>::pi * arg);
            table[i] = static_cast<float>(window * sinc);
        }

        // Whole-number rates whose ratio reduces to num/den with a modest den repeat
        // every den output samples: precompute those den sets of taps.
        const auto in = std::llround(inRate), out = std::llround(outRate);
        if (juce::approximatelyEqual(static_cast<double>(in), inRate)
            && juce::approximatelyEqual(static_cast<double>(out), outRate) && in > 0 && out > 0)
        {
            const auto g = std::gcd(in, out);
            if (out / g <= 8192)
            {
                num = in / g;
                den = out / g;
                phases.resize(static_cast<size_t>(den * tapCount));
                for (juce::int64 p = 0; p < den; ++p)
                    makeTaps(static_cast<double>(p) / static_cast<double>(den), phases.data() + p * tapCount);
            }
        }
    }

    juce::AudioBuffer<float> process(const juce::AudioBuffer<float>& input) const
    {
        const auto inLength = input.getNumSamples();
        const auto outLength = static_cast<int>(std::ceil(inLength / ratio));
        const auto channels = input.getNumChannels();
        juce::AudioBuffer<float> output(channels, outLength);

        // Zeros on both sides, so the inner loop never checks the ends of the file.
        // The taps are normalised over the whole kernel, so the edges fade instead
        // of jumping, and the level is exact everywhere else.
        std::vector<std::vector<float>> padded(static_cast<size_t>(channels));
        for (auto c = 0; c < channels; ++c)
        {
            auto& p = padded[static_cast<size_t>(c)];
            p.assign(static_cast<size_t>(inLength + 2 * reach + 1), 0.0f);
            std::copy_n(input.getReadPointer(c), inLength, p.begin() + reach);
        }

        auto work = [&](int begin, int end)
        {
            std::vector<float> local(static_cast<size_t>(tapCount));
            for (auto j = begin; j < end; ++j)
            {
                juce::int64 whole;
                const float* taps;
                if (den > 0)
                {
                    const auto position = static_cast<juce::int64>(j) * num;
                    whole = position / den;
                    taps = phases.data() + (position % den) * tapCount;
                }
                else
                {
                    const auto centre = j * ratio;
                    whole = static_cast<juce::int64>(std::floor(centre));
                    makeTaps(centre - static_cast<double>(whole), local.data());
                    taps = local.data();
                }

                // Tap t reads input sample whole - reach + 1 + t, which is padded index whole + 1 + t.
                for (auto c = 0; c < channels; ++c)
                    output.setSample(c, j, dot(taps, padded[static_cast<size_t>(c)].data() + whole + 1, tapCount));
            }
        };

        const auto threads = outLength < 65536 ? 1 : juce::jlimit(1, 8, static_cast<int>(std::thread::hardware_concurrency()));
        if (threads == 1)
        {
            work(0, outLength);
            return output;
        }

        std::vector<std::thread> pool;
        const auto chunk = (outLength + threads - 1) / threads;
        for (auto t = 0; t < threads; ++t)
            pool.emplace_back(work, t * chunk, juce::jmin(outLength, (t + 1) * chunk));
        for (auto& thread : pool)
            thread.join();
        return output;
    }

private:
    static constexpr double zeroCrossings = 24.0;
    static constexpr double tableResolution = 512.0;

    static double besselI0(double x)
    {
        double sum = 1.0, term = 1.0;
        for (auto k = 1; k < 64; ++k)
        {
            term *= (x / (2.0 * k)) * (x / (2.0 * k));
            sum += term;
            if (term < sum * 1e-17)
                break;
        }
        return sum;
    }

    double kernel(double distance) const
    {
        const auto position = distance * tableResolution;
        const auto index = static_cast<size_t>(position);
        if (index + 1 >= table.size())
            return 0.0;
        const auto frac = position - static_cast<double>(index);
        return table[index] + frac * (table[index + 1] - table[index]);
    }

    // Taps for an output sample sitting `fraction` (0..1) past an input sample,
    // covering input offsets -reach + 1 .. reach, scaled to sum to exactly 1.
    void makeTaps(double fraction, float* taps) const
    {
        double sum = 0.0;
        for (auto t = 0; t < tapCount; ++t)
        {
            const auto weight = kernel(std::abs(fraction - (t - reach + 1)));
            taps[t] = static_cast<float>(weight);
            sum += weight;
        }
        const auto scale = static_cast<float>(1.0 / sum);
        for (auto t = 0; t < tapCount; ++t)
            taps[t] *= scale;
    }

    // Four running sums, so the compiler can keep the multiply-adds in flight.
    static float dot(const float* a, const float* b, int count) noexcept
    {
        float s0 = 0.0f, s1 = 0.0f, s2 = 0.0f, s3 = 0.0f;
        auto i = 0;
        for (; i + 4 <= count; i += 4)
        {
            s0 += a[i] * b[i];
            s1 += a[i + 1] * b[i + 1];
            s2 += a[i + 2] * b[i + 2];
            s3 += a[i + 3] * b[i + 3];
        }
        for (; i < count; ++i)
            s0 += a[i] * b[i];
        return (s0 + s1) + (s2 + s3);
    }

    double ratio, cutoff, halfWidth;
    int reach, tapCount;
    std::vector<float> table;

    juce::int64 num = 0, den = 0;   // den > 0: polyphase tables in use
    std::vector<float> phases;
};

juce::AudioBuffer<float> resample(const juce::AudioBuffer<float>& input, double inRate, double outRate)
{
    return Resampler(inRate, outRate).process(input);
}
}

AudioPtr toRate(const AudioPtr& audio, double fromRate, double rate)
{
    return juce::approximatelyEqual(fromRate, rate)
             ? audio
             : std::make_shared<const juce::AudioBuffer<float>>(resample(*audio, fromRate, rate));
}

float gainFromDb(float db) noexcept
{
    return db <= -48.0f ? 0.0f : std::pow(10.0f, db / 20.0f);
}

int Rack::latency() const
{
    auto total = instrument != nullptr && !instrument->bypass ? instrument->plugin->getLatencySamples() : 0;
    for (const auto& slot : inserts)   // a bypassed effect still passes audio through its delay
        total += slot->plugin->getLatencySamples();
    return juce::jmax(0, total);
}

void Recorder::push(const float* const* data, int numSamples)
{
    if (writer == nullptr)
        return;
    if (!writer->write(data, numSamples))
        dropped = true;
    written += numSamples;

    for (auto i = 0; i < numSamples; ++i)
    {
        peak = juce::jmax(peak, std::abs(data[0][i]), channels > 1 ? std::abs(data[1][i]) : 0.0f);
        if (++peakFill == peakBlock)
        {
            const auto scope = peakFifo.write(1);
            if (scope.blockSize1 > 0)
                peaks[static_cast<size_t>(scope.startIndex1)] = peak;
            peak = 0.0f;
            peakFill = 0;
        }
    }
}

AudioEngine::AudioEngine()
    : masterTrack(std::make_shared<Track>()), scope(new std::atomic<float>[static_cast<size_t>(scopeSize * 2)])
{
    masterTrack->name = "Master";
    for (auto i = 0; i < scopeSize * 2; ++i)
        scope[static_cast<size_t>(i)].store(0.0f);
    midiBlock.ensureSize(8192);
    liveBlock.ensureSize(8192);
    liveMidi.reset(sampleRate.load());
    plainWork.setSize(2, maxBlock);
}

AudioEngine::~AudioEngine() = default;

void AudioEngine::prepare(double newRate, int maxBlockSize)
{
    const auto oldRate = sampleRate.exchange(newRate);
    maxBlock = juce::jmax(1, maxBlockSize);
    mixBuffer.setSize(2, maxBlock, false, true, true);
    plainWork.setSize(2, maxBlock, false, true, true);
    liveMidi.reset(newRate);

    for (const auto& track : getTracks())
        if (track->rack != nullptr)
            prepareRack(*track->rack);
    if (masterTrack->rack != nullptr)
        prepareRack(*masterTrack->rack);

    if (!juce::approximatelyEqual(oldRate, newRate))
    {
        // Keep the playhead at the same time in seconds.
        position.store(std::llround(static_cast<double>(position.load()) * newRate / oldRate));

        if (juce::MessageManager::getInstanceWithoutCreating() != nullptr
            && !juce::MessageManager::getInstance()->isThisTheMessageThread())
        {
            juce::WeakReference<AudioEngine> self(this);
            juce::MessageManager::callAsync([self, newRate]
            {
                if (auto* engine = self.get())
                    engine->resampleTracksForRate(newRate);
            });
        }
        else
        {
            resampleTracksForRate(newRate);
        }
    }
}

// ---------------------------------------------------------------------------------
// Tracks
// ---------------------------------------------------------------------------------
TrackPtr AudioEngine::makeTrack(juce::String name, juce::AudioBuffer<float> audio, double rate, double engineRate)
{
    auto track = std::make_shared<Track>();
    track->name = std::move(name);
    track->originalRate = rate;
    track->original = std::make_shared<const juce::AudioBuffer<float>>(std::move(audio));
    track->audio = toRate(track->original, rate, engineRate);
    return track;
}

TrackPtr AudioEngine::loadFile(const juce::File& file, double engineRate, juce::String& error)
{
    juce::AudioFormatManager formats;
    formats.registerBasicFormats();

    std::unique_ptr<juce::AudioFormatReader> reader(formats.createReaderFor(file));
    if (reader == nullptr)
    {
        error = file.existsAsFile() ? "can't read this kind of file: " + file.getFileName()
                                    : "file not found: " + file.getFullPathName();
        return nullptr;
    }

    if (reader->sampleRate <= 0 || reader->lengthInSamples <= 0)
    {
        error = "no audio in " + file.getFileName();
        return nullptr;
    }

    if (static_cast<double>(reader->lengthInSamples) / reader->sampleRate > maxClipSeconds)
    {
        error = file.getFileName() + " is longer than 30 minutes";
        return nullptr;
    }

    // Mono stays mono (the mixer sends it to both sides); anything wider keeps the
    // first two channels.
    const auto channels = juce::jlimit(1, 2, static_cast<int>(reader->numChannels));
    const auto length = static_cast<int>(reader->lengthInSamples);
    juce::AudioBuffer<float> audio(channels, length);

    if (!reader->read(&audio, 0, length, 0, true, channels > 1))
    {
        error = "couldn't decode " + file.getFileName();
        return nullptr;
    }

    auto track = makeTrack(file.getFileNameWithoutExtension(), std::move(audio), reader->sampleRate, engineRate);
    track->file = file;
    return track;
}

int AudioEngine::addTrack(TrackPtr track)
{
    jassert(track != nullptr);
    track->id = nextId++;

    auto list = getTracks();
    list.push_back(std::move(track));
    const auto id = list.back()->id;
    setTrackList(std::move(list));
    return id;
}

bool AudioEngine::removeTrack(int id)
{
    auto list = getTracks();
    const auto before = list.size();
    list.erase(std::remove_if(list.begin(), list.end(), [id](const auto& t) { return t->id == id; }), list.end());
    if (list.size() == before)
        return false;

    setTrackList(std::move(list));
    return true;
}

void AudioEngine::clearTracks()
{
    setTrackList({});
    stop();
}

void AudioEngine::setTracks(TrackList newTracks)
{
    for (const auto& track : newTracks)
        nextId = juce::jmax(nextId, track->id + 1);
    setTrackList(std::move(newTracks));
}

TrackPtr AudioEngine::findTrack(int id) const
{
    if (id == 0)
        return masterTrack;
    for (const auto& track : getTracks())
        if (track->id == id)
            return track;
    return nullptr;
}

TrackList AudioEngine::getTracks() const
{
    const juce::ScopedLock hold(editLock);
    return tracks;
}

void AudioEngine::setTrackList(TrackList newList)
{
    {
        const juce::ScopedLock edit(editLock);
        const juce::SpinLock::ScopedLockType hold(lock);
        std::swap(tracks, newList);
    }
    // The old list (and any track only it held) is freed here, outside the lock and
    // never on the audio thread.
}

void AudioEngine::setContent(const TrackPtr& track, std::shared_ptr<const TrackContent> content)
{
    const juce::ScopedLock edit(editLock);
    const juce::SpinLock::ScopedLockType hold(lock);
    std::swap(track->content, content);
}

void AudioEngine::setRack(const TrackPtr& track, RackPtr rack)
{
    {
        const juce::ScopedLock edit(editLock);
        const juce::SpinLock::ScopedLockType hold(lock);
        std::swap(track->rack, rack);
        track->sounding.reset();
    }
    updateLatency();
}

void AudioEngine::setRecorder(const TrackPtr& track, RecorderPtr recorder)
{
    const juce::SpinLock::ScopedLockType hold(lock);
    std::swap(track->recorder, recorder);
}

void AudioEngine::prepareRack(Rack& rack) const
{
    const auto rate = sampleRate.load();
    auto widest = 2;
    auto ready = [&](const SlotPtr& slot)
    {
        if (slot == nullptr)
            return;
        auto& plugin = *slot->plugin;
        if (!juce::approximatelyEqual(plugin.getSampleRate(), rate) || plugin.getBlockSize() != maxBlock)
        {
            plugin.releaseResources();
            plugin.setRateAndBufferSizeDetails(rate, maxBlock);
            plugin.prepareToPlay(rate, maxBlock);
        }
        plugin.setPlayHead(const_cast<PlayHead*>(&playHead));
        widest = juce::jmax(widest, slot->channels());
    };
    ready(rack.instrument);
    for (const auto& slot : rack.inserts)
        ready(slot);
    if (rack.builtIn != nullptr)
        rack.builtIn->ready(rate);
    rack.work.setSize(widest, maxBlock, false, true, true);
}

bool AudioEngine::hasPlugins() const
{
    const juce::ScopedLock edit(editLock);
    if (masterTrack->rack != nullptr && masterTrack->rack->hasPlugins())
        return true;
    return std::any_of(tracks.begin(), tracks.end(), [](const auto& t) { return t->rack != nullptr && t->rack->hasPlugins(); });
}

// Tracks whose plug-ins add no delay wait for the ones that do, so everything lands together.
void AudioEngine::updateLatency()
{
    constexpr auto delayLength = 1 << 16;
    const auto list = getTracks();
    auto longest = 0;
    for (const auto& track : list)
        longest = juce::jmax(longest, track->rack != nullptr ? track->rack->latency() : 0);
    longest = juce::jmin(longest, delayLength - 1);
    maxLatency = longest + (masterTrack->rack != nullptr ? masterTrack->rack->latency() : 0);

    for (const auto& track : list)
    {
        const auto wait = juce::jmax(0, longest - (track->rack != nullptr ? track->rack->latency() : 0));
        if (wait == track->delaySamples.load())
            continue;
        auto line = std::make_shared<juce::AudioBuffer<float>>(2, delayLength);
        line->clear();
        const juce::SpinLock::ScopedLockType hold(lock);
        std::swap(track->delay, line);
        track->delayWrite = 0;
        track->delaySamples = wait;
    }
}

void AudioEngine::resampleTracksForRate(double newRate)
{
    const auto list = getTracks();
    if (list.empty())
        return;

    for (const auto& track : list)
    {
        if (track->original == nullptr)
            continue;
        const auto oldRate = track->audio != nullptr && track->original->getNumSamples() > 0
                               ? track->originalRate * track->audio->getNumSamples() / track->original->getNumSamples()
                               : newRate;
        auto audio = toRate(track->original, track->originalRate, newRate);

        const juce::ScopedLock edit(editLock);
        const juce::SpinLock::ScopedLockType hold(lock);
        std::swap(track->audio, audio);
        track->startSample.store(std::llround(static_cast<double>(track->startSample.load()) * newRate / oldRate));
    }

    if (onTracksChanged)
        onTracksChanged();
}

// ---------------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------------
void AudioEngine::play()
{
    const auto length = getLengthSamples();
    const juce::SpinLock::ScopedLockType hold(lock);
    if (timing.patternLength > 0 ? position.load() >= timing.patternLength : position.load() >= length)
        position.store(0);
    soundFrom = 0;
    playing.store(true);
}

void AudioEngine::pause()
{
    const juce::SpinLock::ScopedLockType hold(lock);
    playing.store(false);
    position.store(juce::jmax<juce::int64>(0, position.load()));
    queueNotesOff();
}

void AudioEngine::stop()
{
    const juce::SpinLock::ScopedLockType hold(lock);
    playing.store(false);
    position.store(0);
    queueNotesOff();
}

void AudioEngine::seekSamples(juce::int64 newPosition)
{
    const auto length = getLengthSamples();
    const juce::SpinLock::ScopedLockType hold(lock);
    if (recording.load())
        return;   // a take stays where it started
    const auto last = timing.patternLength > 0 ? timing.patternLength - 1 : length;
    position.store(juce::jlimit<juce::int64>(0, juce::jmax<juce::int64>(0, last), newPosition));
    queueNotesOff();
}

void AudioEngine::seekSeconds(double seconds)
{
    seekSamples(static_cast<juce::int64>(std::llround(seconds * sampleRate.load())));
}

double AudioEngine::getPositionSeconds() const { return static_cast<double>(position.load()) / sampleRate.load(); }

juce::int64 AudioEngine::lengthOf(const TrackList& list) const
{
    juce::int64 length = 0;
    for (const auto& track : list)
        length = juce::jmax(length, track->endSample());
    return length;
}

juce::int64 AudioEngine::getLengthSamples() const
{
    const juce::ScopedLock edit(editLock);
    return lengthOf(tracks);
}

double AudioEngine::getLengthSeconds() const { return static_cast<double>(getLengthSamples()) / sampleRate.load(); }

void AudioEngine::setTiming(const Timing& newTiming)
{
    const juce::SpinLock::ScopedLockType hold(lock);
    // Switching between Pattern and Song starts from the top: their times don't match.
    if ((timing.patternLength > 0) != (newTiming.patternLength > 0))
        position.store(0);
    else if (newTiming.patternLength > 0 && position.load() >= newTiming.patternLength)
        position.store(0);
    if (!juce::approximatelyEqual(timing.bpm, newTiming.bpm) && newTiming.patternLength > 0)   // keep the beat, not the second
        position.store(std::llround(static_cast<double>(position.load()) * timing.bpm / newTiming.bpm) % newTiming.patternLength);
    timing = newTiming;
}

AudioEngine::Timing AudioEngine::getTiming() const
{
    const juce::SpinLock::ScopedLockType hold(lock);
    return timing;
}

void AudioEngine::startRecording(juce::int64 from, juce::int64 countIn)
{
    takeLiveNotes();
    const juce::SpinLock::ScopedLockType hold(lock);
    queueNotesOff();
    soundFrom = from;
    position.store(from - countIn);
    recording.store(true);
    playing.store(true);
}

void AudioEngine::stopRecording()
{
    const juce::SpinLock::ScopedLockType hold(lock);
    recording.store(false);
    playing.store(false);
    position.store(juce::jmax(soundFrom, position.load()));
    soundFrom = 0;
    queueNotesOff();
}

std::vector<AudioEngine::LiveNote> AudioEngine::takeLiveNotes()
{
    std::vector<LiveNote> out;
    const auto scopeRead = liveNoteFifo.read(liveNoteFifo.getNumReady());
    scopeRead.forEach([&](int index) { out.push_back(liveNotes[static_cast<size_t>(index)]); });
    return out;
}

// ---------------------------------------------------------------------------------
// Mixing
// ---------------------------------------------------------------------------------
void AudioEngine::readClips(const Track& track, juce::AudioBuffer<float>& out, juce::int64 at, int numSamples) const
{
    auto add = [&](const juce::AudioBuffer<float>& audio, juce::int64 start, juce::int64 offset, juce::int64 length,
                   float gain, juce::int64 fadeIn, juce::int64 fadeOut)
    {
        length = juce::jmin<juce::int64>(length, audio.getNumSamples() - offset);
        const auto from = juce::jmax(at, start);
        const auto to = juce::jmin(at + numSamples, start + length);
        if (from >= to)
            return;

        const auto count = static_cast<int>(to - from);
        const auto outOffset = static_cast<int>(from - at);
        const auto inOffset = static_cast<int>(from - start + offset);
        const auto into = from - start;   // how far into the clip
        const auto fading = into < fadeIn || into + count > length - fadeOut;

        for (auto c = 0; c < 2; ++c)
        {
            const auto* in = audio.getReadPointer(audio.getNumChannels() > 1 ? c : 0, inOffset);
            auto* destination = out.getWritePointer(c, outOffset);
            if (!fading)
            {
                juce::FloatVectorOperations::addWithMultiply(destination, in, gain, count);
                continue;
            }
            for (auto i = 0; i < count; ++i)
            {
                auto g = gain;
                if (into + i < fadeIn)
                    g *= static_cast<float>(into + i) / static_cast<float>(fadeIn);
                if (length - (into + i) < fadeOut)
                    g *= static_cast<float>(length - (into + i)) / static_cast<float>(fadeOut);
                destination[i] += in[i] * g;
            }
        }
    };

    if (track.audio != nullptr)
        add(*track.audio, track.startSample.load(std::memory_order_relaxed), 0, track.audio->getNumSamples(), 1.0f, 0, 0);
    if (track.content != nullptr)
        for (const auto& clip : track.content->clips)
            if (clip.source != nullptr && clip.source->audio != nullptr)
                add(*clip.source->audio, clip.start, clip.offset, clip.length, clip.gain, clip.fadeIn, clip.fadeOut);
}

void AudioEngine::runPlugin(PluginSlot& slot, juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midi, int numSamples)
{
    auto& plugin = *slot.plugin;
    const auto ins = plugin.getTotalNumInputChannels();
    const auto outs = plugin.getTotalNumOutputChannels();
    const auto channels = juce::jmin(slot.channels(), buffer.getNumChannels());

    for (auto c = 2; c < channels; ++c)
        buffer.clear(c, 0, numSamples);
    if (ins == 1)   // a mono effect gets the sum
    {
        buffer.applyGain(0, 0, numSamples, 0.5f);
        buffer.addFrom(0, 0, buffer, 1, 0, numSamples, 0.5f);
    }

    juce::AudioBuffer<float> view(buffer.getArrayOfWritePointers(), channels, numSamples);
    {
        const juce::ScopedLock hold(plugin.getCallbackLock());
        if (plugin.isSuspended())
            return;
        if (slot.bypass.load(std::memory_order_relaxed))
            plugin.processBlockBypassed(view, midi);
        else
            plugin.processBlock(view, midi);
    }
    if (outs == 1)
        buffer.copyFrom(1, 0, buffer, 0, 0, numSamples);
}

void AudioEngine::renderChunk(int outOffset, int numSamples, juce::int64 at, bool rolling, const Inputs& inputs)
{
    const auto rate = sampleRate.load(std::memory_order_relaxed);
    const auto sounds = rolling && at >= soundFrom;   // false during a count-in
    const auto patternMode = timing.patternLength > 0;
    const auto live = liveTrack.load(std::memory_order_relaxed);
    const auto stopNotes = std::exchange(notesOff, false);

    {
        juce::AudioPlayHead::PositionInfo info;
        const auto seconds = static_cast<double>(at) / rate;
        const auto beats = seconds * timing.bpm / 60.0;
        info.setTimeInSamples(at);
        info.setTimeInSeconds(seconds);
        info.setBpm(timing.bpm);
        info.setTimeSignature(juce::AudioPlayHead::TimeSignature{ timing.beatsPerBar, 4 });
        info.setPpqPosition(beats);
        info.setPpqPositionOfLastBarStart(std::floor(beats / timing.beatsPerBar) * timing.beatsPerBar);
        info.setIsPlaying(rolling);
        info.setIsRecording(recording.load(std::memory_order_relaxed));
        playHead.info = info;
    }

    auto anySolo = false;
    for (const auto& track : tracks)
        anySolo = anySolo || track->solo.load(std::memory_order_relaxed);

    for (const auto& track : tracks)
    {
        auto* rack = track->rack.get();
        const auto audible = !track->mute.load(std::memory_order_relaxed)
                          && (!anySolo || track->solo.load(std::memory_order_relaxed));
        const auto gain = audible ? gainFromDb(track->gainDb.load(std::memory_order_relaxed)) : 0.0f;
        float gainLeft, gainRight;
        panGains(track->pan.load(std::memory_order_relaxed), gainLeft, gainRight);
        gainLeft *= gain;
        gainRight *= gain;

        // ---- input ----
        const auto which = track->input.load(std::memory_order_relaxed);
        const auto firstInput = which == 1 ? 1 : 0;
        const auto armed = track->armed.load(std::memory_order_relaxed);
        const float* in[2] = { nullptr, nullptr };
        if ((armed || track->monitor.load(std::memory_order_relaxed)) && inputs.count > firstInput)
        {
            in[0] = inputs.data[firstInput];
            in[1] = which == 2 && inputs.count > 1 ? inputs.data[1] : in[0];
            for (auto& pointer : in)
                if (pointer != nullptr)
                    pointer += inputs.offset;
        }
        if (in[0] != nullptr && in[1] != nullptr)
        {
            storeMax(track->peakInput, juce::FloatVectorOperations::findMaximum(in[0], numSamples));
            storeMax(track->peakInput, -juce::FloatVectorOperations::findMinimum(in[0], numSamples));
            if (which == 2)
                storeMax(track->peakInput, -juce::FloatVectorOperations::findMinimum(in[1], numSamples));
            if (track->recorder != nullptr && sounds && recording.load(std::memory_order_relaxed))
                track->recorder->push(in, numSamples);
        }

        if (rack == nullptr && gainLeft + gainRight <= 0.0f && track->lastLeft + track->lastRight <= 0.0f)
            continue;   // silent, with nothing that could still be ringing

        // ---- what it plays ----
        auto& work = rack != nullptr ? rack->work : plainWork;
        for (auto c = 0; c < 2; ++c)
            work.clear(c, 0, numSamples);

        if (rack != nullptr && (rack->instrument != nullptr || rack->builtIn != nullptr))
        {
            midiBlock.clear();
            if (stopNotes)
            {
                for (auto pitch = 0; pitch < 128; ++pitch)
                    if (track->sounding[static_cast<size_t>(pitch)])
                        midiBlock.addEvent(juce::MidiMessage::noteOff(1, pitch), 0);
                track->sounding.reset();
            }

            if (sounds && track->content != nullptr)
            {
                const auto& notes = patternMode ? track->content->pattern : track->content->song;
                auto note = std::lower_bound(notes.begin(), notes.end(), at,
                                             [](const NoteEvent& e, juce::int64 t) { return e.at < t; });
                for (; note != notes.end() && note->at < at + numSamples; ++note)
                {
                    const auto when = static_cast<int>(note->at - at);
                    midiBlock.addEvent(note->on ? juce::MidiMessage::noteOn(1, note->pitch, note->velocity)
                                                : juce::MidiMessage::noteOff(1, note->pitch), when);
                    track->sounding[note->pitch] = note->on;
                }
            }

            if (track->id == live)
                midiBlock.addEvents(liveBlock, outOffset, numSamples, -outOffset);

            if (rack->instrument != nullptr)
                runPlugin(*rack->instrument, work, midiBlock, numSamples);
            else
                rack->builtIn->process(work, midiBlock, numSamples);
        }

        if (sounds && !patternMode)
            readClips(*track, work, at, numSamples);

        if (track->monitor.load(std::memory_order_relaxed) && in[0] != nullptr && in[1] != nullptr)
            for (auto c = 0; c < 2; ++c)
                juce::FloatVectorOperations::add(work.getWritePointer(c), in[c], numSamples);

        if (rack != nullptr)
            for (const auto& slot : rack->inserts)
            {
                midiBlock.clear();
                runPlugin(*slot, work, midiBlock, numSamples);
            }

        if (const auto wait = track->delaySamples.load(std::memory_order_relaxed); wait > 0 && track->delay != nullptr)
        {
            auto& line = *track->delay;
            const auto mask = line.getNumSamples() - 1;
            for (auto c = 0; c < 2; ++c)
            {
                auto* memory = line.getWritePointer(c);
                auto* data = work.getWritePointer(c);
                for (auto i = 0; i < numSamples; ++i)
                {
                    const auto write = (track->delayWrite + i) & mask;
                    memory[write] = data[i];
                    data[i] = memory[(write - wait) & mask];
                }
            }
            track->delayWrite = (track->delayWrite + numSamples) & mask;
        }

        // ---- into the mix ----
        if (track->lastLeft < 0.0f) { track->lastLeft = gainLeft; track->lastRight = gainRight; }
        for (auto c = 0; c < 2; ++c)
        {
            auto& last = c == 0 ? track->lastLeft : track->lastRight;
            const auto target = c == 0 ? gainLeft : gainRight;
            if (juce::exactlyEqual(last, target))
                juce::FloatVectorOperations::addWithMultiply(mixBuffer.getWritePointer(c, outOffset), work.getReadPointer(c), target, numSamples);
            else   // glide to the new level over the block, so moving a fader doesn't click
                mixBuffer.addFromWithRamp(c, outOffset, work.getReadPointer(c), numSamples, last, target);
            storeMax(c == 0 ? track->peakLeft : track->peakRight, work.getMagnitude(c, 0, numSamples) * target);
            last = target;
        }
    }

    // ---- master effects ----
    if (auto* rack = masterTrack->rack.get(); rack != nullptr && !rack->inserts.empty())
    {
        for (auto c = 0; c < 2; ++c)
            rack->work.copyFrom(c, 0, mixBuffer, c, outOffset, numSamples);
        for (const auto& slot : rack->inserts)
        {
            midiBlock.clear();
            runPlugin(*slot, rack->work, midiBlock, numSamples);
        }
        for (auto c = 0; c < 2; ++c)
            mixBuffer.copyFrom(c, outOffset, rack->work, c, 0, numSamples);
    }
}

// The metronome goes straight to the speakers: never into the mix, meters or exports.
void AudioEngine::clickTrack(float* const* out, int numOut, int numSamples, juce::int64 at) const
{
    const auto rate = sampleRate.load(std::memory_order_relaxed);
    const auto perBeat = rate * 60.0 / timing.bpm;
    const auto length = 0.035 * rate;
    for (auto i = 0; i < numSamples; ++i)
    {
        const auto beat = std::floor(static_cast<double>(at + i) / perBeat);
        const auto into = static_cast<double>(at + i) - std::ceil(beat * perBeat);
        if (into < 0.0 || into >= length)
            continue;
        const auto index = static_cast<juce::int64>(beat);
        const auto bar = timing.beatsPerBar;
        const auto first = ((index % bar) + bar) % bar == 0;
        const auto value = static_cast<float>(0.35 * std::sin(juce::MathConstants<double>::twoPi * (first ? 1760.0 : 1175.0) * into / rate)
                                              * std::exp(-into / (0.007 * rate)));
        for (auto c = 0; c < juce::jmin(2, numOut); ++c)
            if (out[c] != nullptr)
                out[c][i] += value;
    }
}

void AudioEngine::audioDeviceIOCallbackWithContext(const float* const* inputChannelData, int numInputChannels,
                                                   float* const* outputChannelData, int numOutputChannels, int numSamples,
                                                   const juce::AudioIODeviceCallbackContext&)
{
    juce::ScopedNoDenormals noDenormals;
    const auto began = juce::Time::getHighResolutionTicks();

    for (auto channel = 0; channel < numOutputChannels; ++channel)
        if (outputChannelData[channel] != nullptr)
            juce::FloatVectorOperations::clear(outputChannelData[channel], numSamples);

    if (mixBuffer.getNumSamples() < numSamples)
        return;   // the device broke its promise about block size; stay silent

    mixBuffer.clear(0, numSamples);

    {
        const juce::SpinLock::ScopedLockType hold(lock);
        if (offline.load())
            return;

        liveBlock.clear();
        liveMidi.removeNextBlockOfMessages(liveBlock, numSamples);

        const auto length = lengthOf(tracks);
        const auto patternMode = timing.patternLength > 0;
        const auto pluginDelay = maxLatency.load();

        for (auto done = 0; done < numSamples;)
        {
            const auto rolling = playing.load();
            const auto at = position.load();
            const auto taking = recording.load();
            juce::int64 chunk = numSamples - done;

            const auto wraps = rolling && (patternMode || (timing.loop && !taking && timing.loopEnd > timing.loopStart && at < timing.loopEnd));
            const auto wrapAt = patternMode ? timing.patternLength : timing.loopEnd;
            if (rolling && at < soundFrom)
                chunk = juce::jmin(chunk, soundFrom - at);
            if (wraps)
                chunk = juce::jmin(chunk, wrapAt - at);
            const auto count = static_cast<int>(juce::jmax<juce::int64>(1, chunk));

            if (taking && rolling && at >= soundFrom)
                for (const auto meta : liveBlock)
                    if (meta.samplePosition >= done && meta.samplePosition < done + count)
                        if (const auto message = meta.getMessage(); message.isNoteOnOrOff())
                            if (const auto slot = liveNoteFifo.write(1); slot.blockSize1 > 0)
                                liveNotes[static_cast<size_t>(slot.startIndex1)] = {
                                    at + meta.samplePosition - done, message.isNoteOn(),
                                    static_cast<juce::uint8>(message.getNoteNumber()), message.getVelocity() };

            renderChunk(done, count, at, rolling, { inputChannelData, numInputChannels, done });

            if (rolling)
            {
                if (timing.metronome || at < soundFrom)
                {
                    float* outs[2] = { numOutputChannels > 0 && outputChannelData[0] != nullptr ? outputChannelData[0] + done : nullptr,
                                       numOutputChannels > 1 && outputChannelData[1] != nullptr ? outputChannelData[1] + done : nullptr };
                    clickTrack(outs, 2, count, at - pluginDelay);   // as late as the music is
                }

                const auto next = at + count;
                if (wraps && next >= wrapAt)
                {
                    position.store(patternMode ? 0 : timing.loopStart);
                    queueNotesOff();
                }
                else if (!patternMode && !taking && next >= length)
                {
                    // End of the song: stop and go back to the start, like ui/engine.js.
                    playing.store(false);
                    position.store(0);
                    queueNotesOff();
                }
                else
                {
                    position.store(next);
                }
            }
            done += count;
        }
    }

    mixPreview(numSamples);

    const auto master = gainFromDb(masterDb.load());
    mixBuffer.applyGain(0, numSamples, master);

    storeMax(masterTrack->peakLeft, mixBuffer.getMagnitude(0, 0, numSamples));
    storeMax(masterTrack->peakRight, mixBuffer.getMagnitude(1, 0, numSamples));
    pushScope(mixBuffer, numSamples);

    // Stereo out to the first two device channels; mono devices get the sum.
    if (numOutputChannels == 1 && outputChannelData[0] != nullptr)
    {
        juce::FloatVectorOperations::addWithMultiply(outputChannelData[0], mixBuffer.getReadPointer(0), 0.5f, numSamples);
        juce::FloatVectorOperations::addWithMultiply(outputChannelData[0], mixBuffer.getReadPointer(1), 0.5f, numSamples);
    }
    else
    {
        for (auto channel = 0; channel < juce::jmin(2, numOutputChannels); ++channel)
            if (outputChannelData[channel] != nullptr)
                juce::FloatVectorOperations::add(outputChannelData[channel], mixBuffer.getReadPointer(channel), numSamples);
    }

    const auto took = juce::Time::highResolutionTicksToSeconds(juce::Time::getHighResolutionTicks() - began);
    const auto share = static_cast<float>(took * sampleRate.load() / numSamples);
    load = share > load.load() ? share : load.load() * 0.98f + share * 0.02f;
}

void AudioEngine::preview(AudioPtr sound)
{
    const auto fadeLength = static_cast<int>(sampleRate.load() * 0.005);
    AudioPtr dropped;   // freed here, after the lock, not on the audio thread
    const juce::SpinLock::ScopedLockType hold(lock);
    dropped = std::move(previews[1].sound);
    previews[1] = std::move(previews[0]);
    previews[1].fade = fadeLength;
    previews[0] = { std::move(sound), 0, -1 };
    previewing = previews[0].sound != nullptr;
}

void AudioEngine::mixPreview(int numSamples)
{
    const juce::SpinLock::ScopedLockType hold(lock);
    const auto fadeLength = static_cast<float>(sampleRate.load() * 0.005);
    for (auto& voice : previews)
    {
        if (voice.sound == nullptr || voice.fade == 0)
            continue;
        const auto length = voice.sound->getNumSamples();
        auto count = juce::jmin(numSamples, length - voice.at);
        if (voice.fade > 0)
            count = juce::jmin(count, voice.fade);
        if (count <= 0)
            continue;
        for (auto channel = 0; channel < 2; ++channel)
        {
            const auto* in = voice.sound->getReadPointer(juce::jmin(channel, voice.sound->getNumChannels() - 1), voice.at);
            if (voice.fade > 0)
                mixBuffer.addFromWithRamp(channel, 0, in, count, voice.fade / fadeLength, (voice.fade - count) / fadeLength);
            else
                mixBuffer.addFrom(channel, 0, in, count);
        }
        voice.at += count;
        if (voice.fade > 0)
            voice.fade -= count;
    }
    if (previews[0].sound == nullptr || previews[0].at >= previews[0].sound->getNumSamples())
        previewing = false;
}

void AudioEngine::audioDeviceAboutToStart(juce::AudioIODevice* device)
{
    prepare(device->getCurrentSampleRate(), device->getCurrentBufferSizeSamples());
}

void AudioEngine::audioDeviceStopped() {}

void AudioEngine::pushScope(const juce::AudioBuffer<float>& block, int numSamples)
{
    auto write = scopeWrite.load(std::memory_order_relaxed);
    for (auto i = 0; i < numSamples; ++i)
    {
        scope[static_cast<size_t>(write)].store(block.getSample(0, i), std::memory_order_relaxed);
        scope[static_cast<size_t>(scopeSize + write)].store(block.getSample(1, i), std::memory_order_relaxed);
        write = (write + 1) % scopeSize;
    }
    scopeWrite.store(write, std::memory_order_release);
    scopeTotal.fetch_add(numSamples, std::memory_order_acq_rel);
}

int AudioEngine::readScopeSince(juce::int64& since, float* left, float* right, int maxSamples) const
{
    const auto total = scopeTotal.load(std::memory_order_acquire);
    const auto write = scopeWrite.load(std::memory_order_acquire);
    const auto count = static_cast<int>(juce::jlimit<juce::int64>(0, juce::jmin(maxSamples, scopeSize), total - since));
    auto read = (write - count + scopeSize) % scopeSize;
    for (auto i = 0; i < count; ++i)
    {
        left[i] = scope[static_cast<size_t>(read)].load(std::memory_order_relaxed);
        right[i] = scope[static_cast<size_t>(scopeSize + read)].load(std::memory_order_relaxed);
        read = (read + 1) % scopeSize;
    }
    since = total;
    return count;
}

// ---------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------
void AudioEngine::render(juce::AudioBuffer<float>& out, juce::int64 start, int numSamples)
{
    const juce::ScopedNoDenormals noDenormals;
    out.clear(0, numSamples);
    soundFrom = 0;
    liveBlock.clear();
    for (const auto& track : tracks)
        track->lastLeft = track->lastRight = -1.0f;   // start at the current levels, no glide

    for (auto done = 0; done < numSamples;)
    {
        const auto count = juce::jmin(maxBlock, numSamples - done);
        mixBuffer.clear(0, count);
        renderChunk(0, count, start + done, true, {});
        for (auto c = 0; c < juce::jmin(2, out.getNumChannels()); ++c)
            out.copyFrom(c, done, mixBuffer, c, 0, count);
        done += count;
    }
}

std::unique_ptr<AudioEngine> AudioEngine::clone() const
{
    auto copy = std::make_unique<AudioEngine>();
    copy->prepare(sampleRate.load(), 512);
    copy->masterDb = masterDb.load();
    copy->timing = getTiming();
    copy->timing.patternLength = 0;

    const juce::ScopedLock edit(editLock);
    for (const auto& track : tracks)
    {
        auto twin = std::make_shared<Track>();
        twin->id = track->id;
        twin->audio = track->audio;
        twin->content = track->content;
        twin->startSample = track->startSample.load();
        twin->gainDb = track->gainDb.load();
        twin->pan = track->pan.load();
        twin->mute = track->mute.load();
        twin->solo = track->solo.load();
        if (track->rack != nullptr && track->rack->builtIn != nullptr)
        {
            twin->rack = std::make_shared<Rack>();
            twin->rack->builtIn = track->rack->builtIn->fresh();
            copy->prepareRack(*twin->rack);
        }
        copy->tracks.push_back(std::move(twin));
    }
    return copy;
}

juce::AudioBuffer<float> AudioEngine::renderSong(const std::function<bool(double)>& progress)
{
    const juce::ScopedNoDenormals noDenormals;
    const auto length = lengthOf(tracks);
    const auto rate = sampleRate.load();
    const auto early = maxLatency.load();   // plug-in delay: skipped, so the file starts on time
    const auto rings = std::any_of(tracks.begin(), tracks.end(), [](const auto& t) { return t->rack != nullptr; })
                    || masterTrack->rack != nullptr;
    const auto longestTail = length > 0 && rings ? static_cast<juce::int64>(8.0 * rate) : 0;

    juce::AudioBuffer<float> mix(2, static_cast<int>(length + longestTail));
    mix.clear();
    if (length == 0)
        return mix;

    soundFrom = 0;
    notesOff = true;
    liveBlock.clear();
    for (const auto& track : tracks)
        track->lastLeft = track->lastRight = -1.0f;

    auto lastSound = length;
    const auto end = length + longestTail + early;
    for (juce::int64 at = 0; at < end; at += maxBlock)
    {
        const auto count = static_cast<int>(juce::jmin<juce::int64>(maxBlock, end - at));
        mixBuffer.clear(0, count);
        renderChunk(0, count, at, true, {});

        const auto skip = static_cast<int>(juce::jlimit<juce::int64>(0, count, early - at));
        if (skip < count)
        {
            const auto to = static_cast<int>(at + skip - early);
            for (auto c = 0; c < 2; ++c)
                mix.copyFrom(c, to, mixBuffer, c, skip, count - skip);
            if (to + count - skip > length)
            {
                if (mixBuffer.getMagnitude(0, count) > 1.0e-4f)   // -80 dB
                    lastSound = to + count - skip;
                else if (to - lastSound > rate * 0.5)
                    break;   // half a second of silence: it's finished ringing
            }
        }
        if (progress && !progress(static_cast<double>(at) / static_cast<double>(end)))
            return {};
    }

    mix.setSize(2, static_cast<int>(juce::jmax(length, lastSound)), true, false, true);
    mix.applyGain(gainFromDb(masterDb.load()));
    return mix;
}

juce::AudioBuffer<float> AudioEngine::renderMix() const { return clone()->renderSong({}); }

void AudioEngine::beginOffline()
{
    {
        const juce::SpinLock::ScopedLockType hold(lock);   // waits for the callback to finish
        offline = true;
        playing = false;
    }
    auto list = getTracks();
    list.push_back(masterTrack);
    for (const auto& track : list)
        if (track->rack != nullptr)
        {
            auto ready = [](const SlotPtr& slot)
            {
                if (slot == nullptr)
                    return;
                slot->plugin->setNonRealtime(true);
                slot->plugin->reset();
            };
            ready(track->rack->instrument);
            for (const auto& slot : track->rack->inserts)
                ready(slot);
            if (track->rack->builtIn != nullptr)
                track->rack->builtIn->silence();
        }
}

juce::AudioBuffer<float> AudioEngine::renderLive(const std::function<bool(double)>& progress)
{
    const auto pattern = timing.patternLength;
    timing.patternLength = 0;
    auto mix = renderSong(progress);
    timing.patternLength = pattern;
    return mix;
}

void AudioEngine::endOffline()
{
    auto list = getTracks();
    list.push_back(masterTrack);
    for (const auto& track : list)
        if (track->rack != nullptr)
        {
            if (track->rack->instrument != nullptr)
                track->rack->instrument->plugin->setNonRealtime(false);
            for (const auto& slot : track->rack->inserts)
                slot->plugin->setNonRealtime(false);
        }
    const juce::SpinLock::ScopedLockType hold(lock);
    queueNotesOff();
    offline = false;
}

std::vector<float> AudioEngine::peaks(const juce::AudioBuffer<float>& audio, int block)
{
    const auto blocks = (audio.getNumSamples() + block - 1) / block;
    std::vector<float> out(static_cast<size_t>(audio.getNumChannels() * blocks * 2));
    auto* o = out.data();
    for (auto c = 0; c < audio.getNumChannels(); ++c)
        for (auto b = 0; b < blocks; ++b)
        {
            const auto start = b * block;
            const auto range = juce::FloatVectorOperations::findMinAndMax(audio.getReadPointer(c, start),
                                                                          juce::jmin(block, audio.getNumSamples() - start));
            *o++ = range.getStart();
            *o++ = range.getEnd();
        }
    return out;
}

void AudioEngine::readSamples(int channel, float* destination, int numSamples) const
{
    numSamples = juce::jmin(numSamples, scopeSize);
    const auto base = (channel > 0 ? scopeSize : 0);
    auto read = (scopeWrite.load(std::memory_order_acquire) - numSamples + scopeSize) % scopeSize;
    for (auto i = 0; i < numSamples; ++i)
    {
        destination[i] = scope[static_cast<size_t>(base + read)].load(std::memory_order_relaxed);
        read = (read + 1) % scopeSize;
    }
}

std::vector<AudioEngine::Meter> AudioEngine::readMeters()
{
    std::vector<Meter> meters;
    meters.push_back({ 0, masterTrack->peakLeft.exchange(0.0f), masterTrack->peakRight.exchange(0.0f), 0.0f });
    for (const auto& track : getTracks())
        meters.push_back({ track->id, track->peakLeft.exchange(0.0f), track->peakRight.exchange(0.0f), track->peakInput.exchange(0.0f) });
    return meters;
}

// ---------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------
juce::String AudioEngine::writeWav(const juce::AudioBuffer<float>& audio, double rate, const juce::File& file, int bitsPerSample)
{
    if (audio.getNumSamples() == 0)
        return "nothing to export: add a track first";
    if (!file.getParentDirectory().createDirectory())
        return "can't create the folder " + file.getParentDirectory().getFullPathName();

    juce::TemporaryFile temp(file);
    std::unique_ptr<juce::OutputStream> stream = temp.getFile().createOutputStream();
    if (stream == nullptr)
        return "can't write to " + file.getFullPathName();

    juce::WavAudioFormat wav;
    auto writer = wav.createWriterFor(stream, juce::AudioFormatWriterOptions{}
                                                 .withSampleRate(rate)
                                                 .withNumChannels(audio.getNumChannels())
                                                 .withBitsPerSample(bitsPerSample));
    if (writer == nullptr)
        return "WAV writer refused " + juce::String(bitsPerSample) + "-bit at " + juce::String(rate) + " Hz";
    if (!writer->writeFromAudioSampleBuffer(audio, 0, audio.getNumSamples()))
        return "write failed (disk full?)";

    writer.reset();   // flushes the header
    if (!temp.overwriteTargetFileWithTemporary())
        return "can't replace " + file.getFullPathName();
    return {};
}

juce::String AudioEngine::exportWav(const juce::File& file, int bitsPerSample) const
{
    return writeWav(renderMix(), sampleRate.load(), file, bitsPerSample);
}
}
