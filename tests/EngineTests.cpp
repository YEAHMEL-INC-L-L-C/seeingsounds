// Headless checks for the native engine: no window, no sound card.
// Build and run with: scripts/ss test
#include <JuceHeader.h>

// These tests compare samples exactly on purpose: a centred track must null bit for bit.
JUCE_BEGIN_IGNORE_WARNINGS_GCC_LIKE("-Wfloat-equal")
#include "../engine/AudioEngine.h"
#include "../engine/Analysis.h"
#include "../engine/Demo.h"

#include <cmath>
#include <iostream>

using namespace seeing_sounds;

namespace
{
int failures = 0;
int checks = 0;

void expect(bool condition, const juce::String& what)
{
    ++checks;
    if (!condition)
    {
        ++failures;
        std::cout << "  FAIL " << what << std::endl;
    }
}

void expectNear(double actual, double wanted, double tolerance, const juce::String& what)
{
    expect(std::abs(actual - wanted) <= tolerance,
           what + " (got " + juce::String(actual, 8) + ", wanted " + juce::String(wanted, 8) + ")");
}

constexpr double rate = 48000.0;

juce::AudioBuffer<float> sine(int channels, int length, double frequency, double sampleRate, float level = 0.5f)
{
    juce::AudioBuffer<float> buffer(channels, length);
    for (auto c = 0; c < channels; ++c)
        for (auto i = 0; i < length; ++i)
            buffer.setSample(c, i, level * static_cast<float>(std::sin(juce::MathConstants<double>::twoPi * frequency * i / sampleRate
                                                                        + c * 0.5)));
    return buffer;
}

juce::AudioBuffer<float> noise(int channels, int length, int seed)
{
    juce::Random random(seed);
    juce::AudioBuffer<float> buffer(channels, length);
    for (auto c = 0; c < channels; ++c)
        for (auto i = 0; i < length; ++i)
            buffer.setSample(c, i, random.nextFloat() - 0.5f);
    return buffer;
}

// Largest difference between a channel of `a` (from aOffset) and `b` (from bOffset).
float maxDifference(const juce::AudioBuffer<float>& a, int aChannel, int aOffset,
                    const juce::AudioBuffer<float>& b, int bChannel, int bOffset, int count, float bGain = 1.0f)
{
    auto worst = 0.0f;
    for (auto i = 0; i < count; ++i)
        worst = juce::jmax(worst, std::abs(a.getSample(aChannel, aOffset + i) - bGain * b.getSample(bChannel, bOffset + i)));
    return worst;
}

juce::AudioBuffer<float> mix(const TrackList& tracks, int length, juce::int64 start = 0)
{
    juce::AudioBuffer<float> out(2, length);
    AudioEngine engine;
    engine.prepare(rate, 512);
    engine.setTracks(tracks);
    engine.render(out, start, length);
    return out;
}

// Runs the device callback the way a sound card would, collecting what it outputs.
juce::AudioBuffer<float> runDevice(AudioEngine& engine, int blocks, int blockSize)
{
    juce::AudioBuffer<float> out(2, blocks * blockSize);
    juce::AudioBuffer<float> block(2, blockSize);
    for (auto b = 0; b < blocks; ++b)
    {
        engine.audioDeviceIOCallbackWithContext(nullptr, 0, block.getArrayOfWritePointers(), 2, blockSize, {});
        out.copyFrom(0, b * blockSize, block, 0, 0, blockSize);
        out.copyFrom(1, b * blockSize, block, 1, 0, blockSize);
    }
    return out;
}

void testGainRule()
{
    std::cout << "gain rule" << std::endl;
    expectNear(gainFromDb(0.0f), 1.0, 1e-7, "0 dB is unity");
    expectNear(gainFromDb(-6.0f), 0.5011872, 1e-6, "-6 dB");
    expectNear(gainFromDb(6.0f), 1.9952623, 1e-6, "+6 dB");
    expect(gainFromDb(-48.0f) == 0.0f, "-48 dB is silence, like ui/engine.js");
}

void testMixer()
{
    std::cout << "mixer" << std::endl;
    const auto length = 4800;
    const auto source = noise(1, length, 1);
    auto track = AudioEngine::makeTrack("mono", source, rate, rate);
    TrackList tracks{ track };

    auto out = mix(tracks, length);
    expect(maxDifference(out, 0, 0, source, 0, 0, length) == 0.0f, "centred mono track nulls exactly on the left");
    expect(maxDifference(out, 1, 0, source, 0, 0, length) == 0.0f, "centred mono track nulls exactly on the right");

    track->gainDb = -6.0f;
    out = mix(tracks, length);
    expect(maxDifference(out, 0, 0, source, 0, 0, length, gainFromDb(-6.0f)) < 1e-7f, "-6 dB track");
    track->gainDb = 0.0f;

    track->pan = -1.0f;
    out = mix(tracks, length);
    expect(maxDifference(out, 0, 0, source, 0, 0, length) == 0.0f, "hard left keeps the left at unity");
    expect(out.getMagnitude(1, 0, length) == 0.0f, "hard left silences the right");
    track->pan = 0.5f;
    out = mix(tracks, length);
    expect(maxDifference(out, 0, 0, source, 0, 0, length, 0.5f) < 1e-7f, "half right: left at 0.5");
    expect(maxDifference(out, 1, 0, source, 0, 0, length) == 0.0f, "half right: right at unity");
    track->pan = 0.0f;

    const auto stereoSource = noise(2, length, 2);
    auto other = AudioEngine::makeTrack("stereo", stereoSource, rate, rate);
    tracks.push_back(other);

    out = mix(tracks, length);
    juce::AudioBuffer<float> sum(2, length);
    for (auto c = 0; c < 2; ++c)
        for (auto i = 0; i < length; ++i)
            sum.setSample(c, i, source.getSample(0, i) + stereoSource.getSample(c, i));
    expect(maxDifference(out, 0, 0, sum, 0, 0, length) < 1e-6f && maxDifference(out, 1, 0, sum, 1, 0, length) < 1e-6f,
           "two tracks sum");

    track->mute = true;
    out = mix(tracks, length);
    expect(maxDifference(out, 1, 0, stereoSource, 1, 0, length) == 0.0f, "muted track drops out");
    track->mute = false;

    other->solo = true;
    out = mix(tracks, length);
    expect(maxDifference(out, 0, 0, stereoSource, 0, 0, length) == 0.0f, "solo leaves only the soloed track");
    track->solo = true;
    out = mix(tracks, length);
    expect(maxDifference(out, 0, 0, sum, 0, 0, length) < 1e-6f, "two soloed tracks both play");
    track->solo = other->solo = false;

    // Clip offset: a track starting at sample 1000 is silent before it.
    other->startSample = 1000;
    out = mix({ other }, length);
    expect(out.getMagnitude(0, 0, 1000) == 0.0f, "silence before a clip starts");
    expect(maxDifference(out, 0, 1000, stereoSource, 0, 0, length - 1000) == 0.0f, "clip starts on its sample");
}

void testTransport()
{
    std::cout << "transport (device callback)" << std::endl;
    AudioEngine engine;
    engine.prepare(rate, 128);

    const auto length = 128 * 10 + 50;
    const auto source = noise(2, length, 3);
    engine.addTrack(AudioEngine::makeTrack("loop", source, rate, rate));
    expect(engine.getLengthSamples() == length, "length is the longest clip");

    auto out = runDevice(engine, 2, 128);
    expect(out.getMagnitude(0, out.getNumSamples()) == 0.0f, "stopped engine is silent");
    expect(engine.getPositionSamples() == 0, "stopped engine doesn't move");

    engine.play();
    out = runDevice(engine, 4, 128);
    expect(engine.getPositionSamples() == 512, "playhead advances one block per callback");
    expect(maxDifference(out, 0, 0, source, 0, 0, 512) == 0.0f && maxDifference(out, 1, 0, source, 1, 0, 512) == 0.0f,
           "plays the track sample for sample");

    engine.seekSamples(1000);
    out = runDevice(engine, 1, 128);
    expect(maxDifference(out, 0, 0, source, 0, 1000, 128) == 0.0f, "seek lands on the exact sample");

    engine.setMasterDb(-6.0f);
    out = runDevice(engine, 1, 128);
    expect(maxDifference(out, 1, 0, source, 1, 1128, 128, gainFromDb(-6.0f)) < 1e-7f, "master gain");
    engine.setMasterDb(0.0f);

    out = runDevice(engine, 2, 128);
    expect(!engine.isPlaying() && engine.getPositionSamples() == 0, "stops and rewinds at the end, like ui/engine.js");

    std::vector<float> scope(128);
    engine.readSamples(0, scope.data(), 128);
    juce::AudioBuffer<float> lastBlock(2, 128);
    lastBlock.clear();
    engine.play();
    engine.seekSamples(256);
    runDevice(engine, 1, 128);
    engine.readSamples(1, scope.data(), 128);
    auto scopeOk = true;
    for (auto i = 0; i < 128; ++i)
        scopeOk = scopeOk && scope[static_cast<size_t>(i)] == source.getSample(1, 256 + i);
    expect(scopeOk, "readSamples returns the last output");

    const auto meters = engine.readMeters();
    expect(meters.size() == 2 && meters[0].left > 0.0f && meters[1].right > 0.0f, "meters see the signal");
    expect(engine.readMeters()[0].left == 0.0f, "meters reset after reading");

    expect(engine.removeTrack(1) && engine.getTracks().empty(), "remove track");
    expect(!engine.removeTrack(1), "removing twice fails");
}

void testResample()
{
    std::cout << "resampling" << std::endl;
    const auto inRate = 44100.0;
    const auto inLength = 44100;
    const auto frequency = 1000.0;
    const auto source = sine(1, inLength, frequency, inRate);

    auto track = AudioEngine::makeTrack("44k", source, inRate, rate);
    const auto& audio = *track->audio;
    expect(audio.getNumSamples() == 48000, "1 s at 44.1 kHz becomes 48000 samples (got "
                                               + juce::String(audio.getNumSamples()) + ")");

    // Away from the edges, it should match a sine computed directly at 48 kHz,
    // in level, pitch and timing.
    const auto wanted = sine(1, 48000, frequency, rate);
    const auto error = maxDifference(audio, 0, 2000, wanted, 0, 2000, 44000);
    expect(error < 1e-3f, "44.1k -> 48k matches the ideal sine to -66 dB (error " + juce::String(error, 6) + ")");

    auto down = AudioEngine::makeTrack("96k", sine(2, 96000, frequency, 96000.0), 96000.0, rate);
    const auto downError = maxDifference(*down->audio, 1, 2000, sine(2, 48000, frequency, rate), 1, 2000, 44000);
    expect(down->audio->getNumSamples() == 48000 && downError < 1e-3f,
           "96k -> 48k, stereo (error " + juce::String(downError, 6) + ")");

    auto up = AudioEngine::makeTrack("48k", sine(2, 48000, frequency, rate), rate, 44100.0);
    const auto upError = maxDifference(*up->audio, 0, 2000, sine(2, 44100, frequency, 44100.0), 0, 2000, 40000);
    expect(up->audio->getNumSamples() == 44100 && upError < 1e-3f, "48k -> 44.1k (error " + juce::String(upError, 6) + ")");

    // A rate that isn't a whole number takes the slower general path; it must agree.
    const auto oddRate = 44100.5;
    auto odd = AudioEngine::makeTrack("odd", sine(1, 44100, frequency, oddRate), oddRate, rate);
    const auto oddError = maxDifference(*odd->audio, 0, 2000, wanted, 0, 2000, 44000);
    expect(oddError < 1e-3f, "44100.5 Hz -> 48k, general path (error " + juce::String(oddError, 6) + ")");

    // 30 kHz can't exist at 48 kHz. Without a proper filter it would fold back to 18 kHz.
    auto ultrasonic = AudioEngine::makeTrack("30k", sine(1, 96000, 30000.0, 96000.0), 96000.0, rate);
    const auto alias = ultrasonic->audio->getMagnitude(0, 2000, 44000);
    expect(alias < 1e-3f, "96k -> 48k removes a 30 kHz tone instead of aliasing it (level "
                              + juce::String(juce::Decibels::gainToDecibels(alias / 0.5f), 1) + " dB)");

    expect(track->original->getNumSamples() == inLength, "the original is kept for rate changes");

    // Speed check: a 3-minute stereo file at 44.1 kHz.
    const auto big = noise(2, 44100 * 180, 9);
    const auto started = juce::Time::getMillisecondCounterHiRes();
    auto bigTrack = AudioEngine::makeTrack("3 min", big, 44100.0, rate);
    std::cout << "  (3 min stereo 44.1k -> 48k took "
              << juce::roundToInt(juce::Time::getMillisecondCounterHiRes() - started) << " ms)" << std::endl;
    expect(bigTrack->audio->getNumSamples() == 48000 * 180, "3 min resampled length");
}

void testFilesAndExport()
{
    std::cout << "files and export" << std::endl;
    const juce::TemporaryFile wavFile(".wav"), flacFile(".flac"), exportFile(".wav");

    // Write a 44.1 kHz WAV and a 48 kHz FLAC the way another app would.
    auto writeFile = [](juce::AudioFormat& format, const juce::File& file, const juce::AudioBuffer<float>& audio,
                        double fileRate, int bits)
    {
        std::unique_ptr<juce::OutputStream> stream = file.createOutputStream();
        auto writer = format.createWriterFor(stream, juce::AudioFormatWriterOptions{}
                                                         .withSampleRate(fileRate)
                                                         .withNumChannels(audio.getNumChannels())
                                                         .withBitsPerSample(bits));
        return writer != nullptr && writer->writeFromAudioSampleBuffer(audio, 0, audio.getNumSamples());
    };

    juce::WavAudioFormat wav;
    juce::FlacAudioFormat flac;
    const auto wavAudio = sine(2, 44100, 440.0, 44100.0);
    const auto flacAudio = noise(1, 24000, 4);
    expect(writeFile(wav, wavFile.getFile(), wavAudio, 44100.0, 24), "write a test WAV");
    expect(writeFile(flac, flacFile.getFile(), flacAudio, rate, 24), "write a test FLAC");

    juce::String error;
    auto wavTrack = AudioEngine::loadFile(wavFile.getFile(), rate, error);
    expect(wavTrack != nullptr, "load WAV: " + error);
    auto flacTrack = AudioEngine::loadFile(flacFile.getFile(), rate, error);
    expect(flacTrack != nullptr, "load FLAC: " + error);
    if (wavTrack == nullptr || flacTrack == nullptr)
        return;

    expect(wavTrack->audio->getNumChannels() == 2 && wavTrack->audio->getNumSamples() == 48000, "WAV resampled to 48k");
    expect(flacTrack->audio->getNumChannels() == 1 && flacTrack->audio->getNumSamples() == 24000, "FLAC stays mono at 48k");
    expect(maxDifference(*flacTrack->audio, 0, 0, flacAudio, 0, 0, 24000) < 1.0f / (1 << 22), "FLAC decodes to 24-bit accuracy");
    expect(wavTrack->name == wavFile.getFile().getFileNameWithoutExtension(), "track named after the file");

    expect(AudioEngine::loadFile(juce::File("/no/such/file.wav"), rate, error) == nullptr && error.contains("not found"),
           "a missing file gives a clear error");

    AudioEngine engine;
    engine.prepare(rate, 512);
    expect(engine.exportWav(exportFile.getFile()).contains("nothing to export"), "export refuses an empty song");

    engine.addTrack(wavTrack);
    engine.addTrack(flacTrack);
    flacTrack->gainDb = -3.0f;
    flacTrack->pan = 0.25f;
    flacTrack->startSample = 6000;
    engine.setMasterDb(-1.0f);

    const auto exportError = engine.exportWav(exportFile.getFile());
    expect(exportError.isEmpty(), "export: " + exportError);

    juce::AudioFormatManager formats;
    formats.registerBasicFormats();
    std::unique_ptr<juce::AudioFormatReader> reader(formats.createReaderFor(exportFile.getFile()));
    expect(reader != nullptr, "exported file reads back");
    if (reader == nullptr)
        return;

    expect(reader->bitsPerSample == 24 && reader->numChannels == 2 && juce::approximatelyEqual(reader->sampleRate, rate),
           "export is 24-bit stereo at the engine rate");
    expect(reader->lengthInSamples == 48000, "export is as long as the song (got " + juce::String(reader->lengthInSamples) + ")");

    juce::AudioBuffer<float> exported(2, 48000);
    reader->read(&exported, 0, 48000, 0, true, true);
    auto expected = mix(engine.getTracks(), 48000);
    expected.applyGain(gainFromDb(-1.0f));
    const auto error24 = juce::jmax(maxDifference(exported, 0, 0, expected, 0, 0, 48000),
                                    maxDifference(exported, 1, 0, expected, 1, 0, 48000));
    expect(error24 < 1.0f / (1 << 22), "exported audio matches the mix to 24-bit accuracy (error "
                                           + juce::String(error24, 9) + ")");

    // A device at 44.1 kHz: tracks get resampled and keep their settings.
    engine.prepare(44100.0, 512);
    const auto again = engine.findTrack(flacTrack->id);
    expect(again != nullptr && again->audio->getNumSamples() == 22050 && again->startSample.load() == 5513
               && juce::approximatelyEqual(again->gainDb.load(), -3.0f),
           "switching the device to 44.1 kHz resamples tracks and keeps their settings");
}
}

// EBU Tech 3341 / 3342 test signals: the meter must read what the standard says.
static void testAnalysis()
{
    std::cout << "loudness and analysis (EBU test signals)" << std::endl;
    auto tone = [](double dbfs, double seconds, double frequency = 1000.0)
    {
        return sine(2, juce::roundToInt(seconds * rate), frequency, rate,
                    static_cast<float>(juce::Decibels::decibelsToGain(dbfs)));
    };
    auto sameSine = [](juce::AudioBuffer<float> b)   // both channels in phase, as the EBU signals are
    {
        b.copyFrom(1, 0, b, 0, 0, b.getNumSamples());
        return b;
    };

    auto a = analyseMix(sameSine(tone(-23.0, 20.0)), rate);
    expectNear(a.integrated, -23.0, 0.1, "EBU 3341 #1: 1 kHz at -23 dBFS reads -23.0 LUFS integrated");
    expectNear(a.momentary.back(), -23.0, 0.1, "momentary -23.0");
    expectNear(a.shortTerm.back(), -23.0, 0.1, "short term -23.0");
    expect(a.momentary.size() == 200, "one momentary value per 100 ms");

    a = analyseMix(sameSine(tone(-33.0, 20.0)), rate);
    expectNear(a.integrated, -33.0, 0.1, "EBU 3341 #2: -33 dBFS reads -33.0 LUFS");

    // 3342 #1: 20 s at -20 dBFS then 20 s at -30 dBFS has a loudness range of 10 LU.
    auto steps = sameSine(tone(-20.0, 40.0));
    steps.applyGain(juce::roundToInt(20.0 * rate), steps.getNumSamples() - juce::roundToInt(20.0 * rate),
                    static_cast<float>(juce::Decibels::decibelsToGain(-10.0)));
    a = analyseMix(steps, rate);
    expectNear(a.range, 10.0, 1.0, "EBU 3342 #1: loudness range 10 LU");

    // A quarter-rate sine sampled 45 degrees off its peaks: the samples reach only
    // 0.707 of the real peak, which true peak must still find.
    juce::AudioBuffer<float> between(2, 48000);
    for (auto c = 0; c < 2; ++c)
        for (auto i = 0; i < 48000; ++i)
            between.setSample(c, i, 0.5f * static_cast<float>(std::sin(juce::MathConstants<double>::halfPi * i
                                                                        + juce::MathConstants<double>::pi / 4)));
    a = analyseMix(between, rate);
    expectNear(a.truePeak, -6.02, 0.5, "true peak finds the peak between samples (sample peak is -9.0)");

    juce::AudioBuffer<float> silence(2, 48000);
    silence.clear();
    a = analyseMix(silence, rate);
    expect(std::isinf(a.integrated) && std::isnan(a.range) && std::isinf(a.truePeak),
           "silence: no integrated loudness, range or true peak");

    a = analyseMix(sameSine(tone(-12.0, 10.0)), rate);
    expect(a.spectrogramWidth == 1200 && a.spectrogramHeight == 160 && a.spectrogram.size() == 1200 * 160,
           "spectrogram is 1200 x 160");
    auto brightest = 0;
    for (auto row = 0; row < 160; ++row)
        if (a.spectrogram[static_cast<size_t>(row * 1200 + 600)] > a.spectrogram[static_cast<size_t>(brightest * 1200 + 600)])
            brightest = row;
    const auto expectedRow = 159 - static_cast<int>(160.0 * std::log10(1000.0 / 20.0) / 3.0);
    expect(std::abs(brightest - expectedRow) <= 2, "a 1 kHz tone lights the 1 kHz row (row " + juce::String(brightest)
                                                       + ", wanted " + juce::String(expectedRow) + ")");

    bool cancelled = analyseMix(steps, rate, [] { return true; }).cancelled;
    expect(cancelled, "analysis can be cancelled");
}

static void testDemo()
{
    std::cout << "demo session" << std::endl;
    const auto tracks = makeDemoTracks(rate);
    expect(tracks.size() == 4 && tracks[0]->name == "Drums" && tracks[1]->name == "808" && tracks[2]->name == "Keys"
               && tracks[3]->name == "Lead",
           "four tracks: Drums, 808, Keys, Lead");
    expect(tracks[0]->audio->getNumSamples() == 1024000, "32 beats at 90 BPM = 1,024,000 samples at 48 kHz");
    for (const auto& track : tracks)
    {
        const auto peak = track->audio->getMagnitude(0, track->audio->getNumSamples());
        expect(peak > 0.01f && peak < 1.0f, track->name + " has sound and doesn't clip (peak " + juce::String(peak, 3) + ")");
    }
}

// ---------------------------------------------------------------------------------
// Songs: clips, notes, recording, plug-in delay
// ---------------------------------------------------------------------------------
namespace
{
SourcePtr makeSource(const juce::AudioBuffer<float>& audio)
{
    auto source = std::make_shared<Source>();
    source->original = source->audio = std::make_shared<const juce::AudioBuffer<float>>(audio);
    source->originalRate = rate;
    return source;
}

TrackPtr songTrack(int id, TrackContent content)
{
    auto track = std::make_shared<Track>();
    track->id = id;
    track->content = std::make_shared<const TrackContent>(std::move(content));
    return track;
}

// Passes audio through `delay` samples late and says so, like a look-ahead limiter.
class LatePlugin final : public juce::AudioPluginInstance
{
public:
    explicit LatePlugin(int delayIn)
        : AudioPluginInstance(BusesProperties().withInput("In", juce::AudioChannelSet::stereo()).withOutput("Out", juce::AudioChannelSet::stereo())),
          delay(delayIn), memory(2, delayIn)
    {
        memory.clear();
        setLatencySamples(delay);
    }
    void fillInPluginDescription(juce::PluginDescription&) const override {}
    const juce::String getName() const override { return "Late"; }
    void prepareToPlay(double, int) override {}
    void releaseResources() override {}
    void reset() override { memory.clear(); }
    using AudioPluginInstance::processBlock;
    void processBlock(juce::AudioBuffer<float>& buffer, juce::MidiBuffer&) override
    {
        for (auto i = 0; i < buffer.getNumSamples(); ++i)
        {
            for (auto c = 0; c < 2; ++c)
            {
                const auto old = memory.getSample(c, at);
                memory.setSample(c, at, buffer.getSample(c, i));
                buffer.setSample(c, i, old);
            }
            at = (at + 1) % delay;
        }
        if (auto info = getPlayHead()->getPosition())
            tempo = info->getBpm().orFallback(0.0);
    }
    double getTailLengthSeconds() const override { return 0.0; }
    bool acceptsMidi() const override { return false; }
    bool producesMidi() const override { return false; }
    juce::AudioProcessorEditor* createEditor() override { return nullptr; }
    bool hasEditor() const override { return false; }
    int getNumPrograms() override { return 1; }
    int getCurrentProgram() override { return 0; }
    void setCurrentProgram(int) override {}
    const juce::String getProgramName(int) override { return {}; }
    void changeProgramName(int, const juce::String&) override {}
    void getStateInformation(juce::MemoryBlock&) override {}
    void setStateInformation(const void*, int) override {}

    int delay, at = 0;
    double tempo = 0.0;
    juce::AudioBuffer<float> memory;
};

int firstSound(const juce::AudioBuffer<float>& audio, float above = 1.0e-5f)
{
    for (auto i = 0; i < audio.getNumSamples(); ++i)
        if (std::abs(audio.getSample(0, i)) > above)
            return i;
    return -1;
}
}

static void testSongs()
{
    std::cout << "clips" << std::endl;
    const auto audio = noise(2, 48000, 21);
    const auto source = makeSource(audio);

    // Slice a clip at an awkward sample: the pieces must null against the whole.
    TrackContent sliced;
    sliced.clips = { { source, 1000, 0, 12345 }, { source, 1000 + 12345, 12345, 48000 - 12345 } };
    sliced.end = 49000;
    auto out = mix({ songTrack(1, sliced) }, 49000);
    expect(maxDifference(out, 0, 1000, audio, 0, 0, 48000) == 0.0f && maxDifference(out, 1, 1000, audio, 1, 0, 48000) == 0.0f,
           "a sliced clip plays back exactly like the uncut one");

    TrackContent faded;
    faded.clips = { { source, 0, 0, 48000, 4800, 4800, 1.0f } };
    faded.end = 48000;
    out = mix({ songTrack(1, faded) }, 48000);
    expect(out.getSample(0, 0) == 0.0f && std::abs(out.getSample(0, 2400) - audio.getSample(0, 2400) * 0.5f) < 1e-6f
               && maxDifference(out, 0, 4800, audio, 0, 4800, 38400) == 0.0f,
           "fades reach half way at their middle and leave the rest alone");

    std::cout << "notes and patterns" << std::endl;
    juce::AudioBuffer<float> tick(1, 4);
    tick.clear();
    tick.setSample(0, 0, 1.0f);
    auto drum = [&](TrackContent content)
    {
        auto track = songTrack(1, std::move(content));
        track->rack = std::make_shared<Rack>();
        track->rack->builtIn = makeSampler(makeSource(tick));
        return track;
    };
    auto hits = [](std::initializer_list<juce::int64> times)
    {
        std::vector<NoteEvent> events;
        for (auto t : times)
        {
            events.push_back({ t, true, 60, 102 });   // 0.8 of full, the normal hit
            events.push_back({ t + 10, false, 60, 0 });
        }
        return events;
    };
    auto found = [](const juce::AudioBuffer<float>& b)
    {
        std::vector<int> at;
        for (auto i = 0; i < b.getNumSamples(); ++i)
            if (std::abs(b.getSample(0, i)) > 0.5f)
                at.push_back(i);
        return at;
    };

    {
        AudioEngine engine;
        engine.prepare(rate, 128);
        TrackContent content;
        content.song = hits({ 0, 333, 6000 });
        content.pattern = hits({ 0, 500 });
        content.end = 12000;
        auto track = drum(content);
        engine.prepareRack(*track->rack);
        engine.setTracks({ track });
        engine.play();
        expect(found(runDevice(engine, 60, 128)) == std::vector<int>({ 0, 333, 6000 }), "song notes land on their exact samples");

        AudioEngine::Timing timing;
        timing.patternLength = 1000;   // shorter than eight blocks, and not a whole number of them
        engine.setTiming(timing);
        engine.stop();
        engine.play();
        expect(found(runDevice(engine, 20, 128)) == std::vector<int>({ 0, 500, 1000, 1500, 2000, 2500 }),
               "Pattern mode loops to the sample, even inside a block");

        timing = {};
        timing.loop = true;
        timing.loopStart = 300;
        timing.loopEnd = 700;
        engine.setTiming(timing);
        engine.stop();
        engine.play();
        expect(found(runDevice(engine, 12, 128)) == std::vector<int>({ 0, 333, 733, 1133, 1533 }), "Song mode loops a selected range");
    }

    {
        auto track = songTrack(1, {});
        TrackContent content;
        content.song = { { 4800, true, 69, 102 }, { 28800, false, 69, 0 } };
        content.end = 28800;
        track->content = std::make_shared<const TrackContent>(content);
        track->rack = std::make_shared<Rack>();
        track->rack->builtIn = makeViceKeys();
        AudioEngine engine;
        engine.prepare(rate, 256);
        engine.prepareRack(*track->rack);
        engine.setTracks({ track });
        const auto song = engine.renderMix();
        expect(std::abs(firstSound(song) - 4800) < 20, "Vice Keys starts on its note (sample " + juce::String(firstSound(song)) + ")");
        expect(song.getNumSamples() > 28800 && song.getMagnitude(0, song.getNumSamples()) > 0.02f
                   && song.getMagnitude(0, song.getNumSamples()) < 1.0f,
               "the last note rings out past the end, at a sane level (peak " + juce::String(song.getMagnitude(0, song.getNumSamples()), 3) + ")");
        auto strength = [&song](double hz)   // how much of one frequency is in the held note
        {
            auto re = 0.0, im = 0.0;
            for (auto i = 9600; i < 28800; ++i)
            {
                const auto window = 0.5 - 0.5 * std::cos(juce::MathConstants<double>::twoPi * (i - 9600) / 19200.0);
                re += window * song.getSample(0, i) * std::cos(juce::MathConstants<double>::twoPi * hz * i / rate);
                im += window * song.getSample(0, i) * std::sin(juce::MathConstants<double>::twoPi * hz * i / rate);
            }
            return std::sqrt(re * re + im * im);
        };
        expect(strength(440.0) > 20.0 * strength(415.3) && strength(440.0) > 20.0 * strength(466.2), "Vice Keys plays A4 in tune");
    }

    std::cout << "plug-in delay" << std::endl;
    {
        AudioEngine engine;
        engine.prepare(rate, 256);
        TrackContent content;
        content.clips = { { source, 0, 0, 48000 } };
        content.end = 48000;
        auto dry = songTrack(1, content);
        auto wet = songTrack(2, content);
        auto slot = std::make_shared<PluginSlot>();
        slot->plugin = std::make_unique<LatePlugin>(777);
        auto* late = static_cast<LatePlugin*>(slot->plugin.get());
        auto rack = std::make_shared<Rack>();
        rack->inserts.push_back(slot);
        engine.prepareRack(*rack);
        engine.setTracks({ dry, wet });
        engine.setRack(wet, rack);
        AudioEngine::Timing timing;
        timing.bpm = 93.5;
        engine.setTiming(timing);
        expect(engine.getLatencySamples() == 777 && engine.hasPlugins(), "the engine sees a plug-in's delay");

        engine.beginOffline();
        auto silent = runDevice(engine, 2, 256);
        expect(silent.getMagnitude(0, 512) == 0.0f, "the sound card is silent while a song renders");
        const auto song = engine.renderLive({});
        engine.endOffline();
        auto worst = 0.0f;
        for (auto i = 0; i < 48000; ++i)
            worst = juce::jmax(worst, std::abs(song.getSample(0, i) - 2.0f * audio.getSample(0, i)));
        expect(worst < 1e-6f, "a delayed track lines up with a dry one, and the render starts on time (error " + juce::String(worst, 8) + ")");
        expect(juce::approximatelyEqual(late->tempo, 93.5), "plug-ins are told the tempo");

        slot->bypass = true;
        engine.setRack(wet, {});
        expect(engine.getLatencySamples() == 0, "removing it removes the delay");
    }

    std::cout << "recording" << std::endl;
    {
        // A fake interface: input 1 counts up from the start, input 2 is quieter.
        constexpr auto block = 128;
        const auto voice = noise(2, block * 400, 33);
        const juce::TemporaryFile takeFile(".wav");
        juce::TimeSliceThread disk("disk");
        disk.startThread();

        AudioEngine engine;
        engine.prepare(rate, block);
        TrackContent backing;
        backing.clips = { { source, 0, 0, 48000 } };
        backing.end = 48000;
        auto vocal = songTrack(2, {});
        vocal->armed = true;
        vocal->input = 1;
        engine.setTracks({ songTrack(1, backing), vocal });

        auto recorder = std::make_shared<Recorder>();
        recorder->file = takeFile.getFile();
        recorder->input = 1;
        std::unique_ptr<juce::OutputStream> stream = takeFile.getFile().createOutputStream();
        juce::WavAudioFormat wav;
        auto writer = wav.createWriterFor(stream, juce::AudioFormatWriterOptions{}.withSampleRate(rate).withNumChannels(1).withBitsPerSample(24));
        recorder->writer = std::make_unique<juce::AudioFormatWriter::ThreadedWriter>(writer.release(), disk, 1 << 16);
        engine.setRecorder(vocal, recorder);

        constexpr auto from = 5000, countIn = 1234;
        AudioEngine::Timing timing;
        timing.bpm = 60.0 * rate / 3800.0;   // puts a beat 34 samples into this very short count-in
        engine.setTiming(timing);
        engine.startRecording(from, countIn);
        juce::AudioBuffer<float> outBlock(2, block);
        auto heard = juce::AudioBuffer<float>(2, block * 400);
        for (auto b = 0; b < 400; ++b)
        {
            const float* in[2] = { voice.getReadPointer(0, b * block), voice.getReadPointer(1, b * block) };
            engine.audioDeviceIOCallbackWithContext(in, 2, outBlock.getArrayOfWritePointers(), 2, block, {});
            for (auto c = 0; c < 2; ++c)
                heard.copyFrom(c, b * block, outBlock, c, 0, block);
            if (b % 50 == 0)
                juce::Thread::sleep(2);
        }
        const auto lastInput = vocal->peakInput.load();
        engine.stopRecording();
        engine.setRecorder(vocal, {});
        recorder->writer.reset();   // finishes the file
        const auto expected = block * 400 - countIn;

        expect(engine.getPositionSamples() == from + expected, "recording runs past the end of the song instead of stopping");
        expect(!recorder->dropped && recorder->written == expected, "no samples dropped, and the count-in isn't recorded");
        expect(lastInput > 0.4f, "the armed track shows its input level");

        juce::String error;
        const auto take = AudioEngine::loadFile(takeFile.getFile(), rate, error);
        expect(take != nullptr && take->audio->getNumChannels() == 1 && take->audio->getNumSamples() == expected, "the take is a mono file of the right length: " + error);
        if (take != nullptr)
            expect(maxDifference(*take->audio, 0, 0, voice, 1, countIn, expected) < 1.0f / (1 << 22),
                   "the take is input 2, starting on the sample the count-in ended");
        expect(heard.getMagnitude(0, 0, 200) > 0.05f, "the count-in clicks");
        expect(maxDifference(heard, 0, countIn, audio, 0, from, 20000) == 0.0f, "the song plays while you record, with the mic kept out of it");
    }
}

void testKitAndPreview()
{
    std::cout << "drum kit and sound preview" << std::endl;

    for (const auto& sound : soundKit())
    {
        const juce::String id(sound.id);
        const auto drum = makeDrum(id, rate);
        const auto length = drum.getNumSamples();
        const auto peak = length > 0 ? drum.getMagnitude(0, length) : 0.0f;
        expect(length > 0 && peak > 0.1f && peak <= 1.0f, id + " makes a sound without clipping (peak " + juce::String(peak, 3) + ")");
        expect(length > 0 && std::abs(drum.getSample(0, length - 1)) < 0.01f, id + " ends quietly");
        expect(maxDifference(drum, 0, 0, makeDrum(id, rate), 0, 0, length) == 0.0f, id + " is the same every time");

        if (juce::String(sound.group) == "808s")
        {
            // Once the drop is over, count whole cycles to find the note.
            auto first = -1.0, last = -1.0;
            auto cycles = 0;
            for (auto i = static_cast<int>(0.25 * rate); i < juce::jmin(length - 1, static_cast<int>(0.7 * rate)); ++i)
                if (const auto a = drum.getSample(0, i), b = drum.getSample(0, i + 1); a < 0.0f && b >= 0.0f)
                {
                    last = i + a / (a - b);
                    if (first < 0.0) first = last; else ++cycles;
                }
            const auto hz = cycles * rate / (last - first);
            const auto cents = 1200.0 * std::log2(hz / 32.703196);
            expect(std::abs(cents) < 5.0, id + " is tuned to C (" + juce::String(cents, 2) + " cents off)");
        }
    }
    expect(makeDrum("nothing", rate).getNumSamples() == 0, "an unknown kit id gives nothing");

    AudioEngine engine;
    engine.prepare(rate, 256);
    const auto one = noise(2, 1000, 71), two = noise(1, 5000, 72);
    engine.preview(std::make_shared<juce::AudioBuffer<float>>(one));
    expect(engine.isPreviewing(), "a preview starts");
    auto out = runDevice(engine, 8, 256);
    expect(maxDifference(out, 0, 0, one, 0, 0, 1000) == 0.0f && maxDifference(out, 1, 0, one, 1, 0, 1000) == 0.0f, "a preview plays while the song is stopped, untouched");
    expect(out.getMagnitude(0, 1000, 1048) == 0.0f && !engine.isPreviewing(), "it plays once, then stops");
    expect(engine.getPositionSamples() == 0 && !engine.isPlaying(), "a preview doesn't move the song");

    const auto song = noise(2, 20000, 73);
    engine.addTrack(AudioEngine::makeTrack("song", song, rate, rate));
    engine.preview(std::make_shared<juce::AudioBuffer<float>>(two));
    const auto mixdown = engine.renderMix();
    expect(maxDifference(mixdown, 0, 0, song, 0, 0, 20000) == 0.0f, "a preview never gets into an export");

    engine.play();
    out = runDevice(engine, 4, 256);
    auto both = song;
    both.addFrom(0, 0, two, 0, 0, 5000);
    expect(maxDifference(out, 0, 0, both, 0, 0, 1024) < 1e-6f, "it plays over the beat");

    engine.preview(std::make_shared<juce::AudioBuffer<float>>(one));
    out = runDevice(engine, 4, 256);
    const auto fade = static_cast<int>(rate * 0.005);
    auto after = song;
    after.addFrom(0, 1024 + fade, one, 0, fade, 1000 - fade);
    expect(maxDifference(out, 0, fade, after, 0, 1024 + fade, 1000 - fade) < 1e-6f, "the next sound replaces the last one within 5 ms");
    engine.preview(nullptr);
    expect(!engine.isPreviewing(), "a preview can be stopped");
}

int main()
{
    juce::ScopedJuceInitialiser_GUI juce;   // message manager for the engine's callbacks

    testGainRule();
    testMixer();
    testTransport();
    testResample();
    testFilesAndExport();
    testAnalysis();
    testDemo();
    testSongs();
    testKitAndPreview();

    std::cout << checks << " checks, " << failures << " failed" << std::endl;
    return failures == 0 ? 0 : 1;
}
JUCE_END_IGNORE_WARNINGS_GCC_LIKE
