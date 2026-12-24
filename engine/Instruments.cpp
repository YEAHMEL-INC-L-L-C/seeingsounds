#include "Instruments.h"

#include <cmath>

namespace seeing_sounds
{
void BuiltInInstrument::process(juce::AudioBuffer<float>& buffer, const juce::MidiBuffer& midi, int numSamples)
{
    auto* left = buffer.getWritePointer(0);
    auto* right = buffer.getWritePointer(buffer.getNumChannels() > 1 ? 1 : 0);
    auto at = 0;

    for (const auto meta : midi)
    {
        const auto when = juce::jlimit(at, numSamples, meta.samplePosition);
        if (when > at)
            render(left + at, right + at, when - at);
        at = when;

        const auto message = meta.getMessage();
        if (message.isNoteOn())
            noteOn(message.getNoteNumber(), message.getFloatVelocity());
        else if (message.isNoteOff())
            noteOff(message.getNoteNumber());
        else if (message.isAllNotesOff() || message.isAllSoundOff())
            silence();
    }

    if (at < numSamples)
        render(left + at, right + at, numSamples - at);
}

namespace
{
class ViceKeys final : public BuiltInInstrument
{
public:
    void prepare(double sampleRate) override
    {
        rate = sampleRate;
        silence();
    }

    void noteOn(int pitch, float velocity) override
    {
        // A free voice, else the oldest.
        auto* voice = &voices[0];
        for (auto& v : voices)
        {
            if (!v.on && v.level < 1.0e-4f) { voice = &v; break; }
            if (v.age > voice->age) voice = &v;
        }

        const auto hz = 440.0 * std::pow(2.0, (pitch - 69) / 12.0);
        *voice = Voice{};
        voice->pitch = pitch;
        voice->velocity = velocity;
        voice->on = true;
        voice->sawStep = hz / rate;
        voice->squareStep = 0.5 * hz * std::pow(2.0, 7.0 / 1200.0) / rate;
        voice->brightFrom = juce::jmin(12000.0, 900.0 + hz * 4.0);
        voice->brightTo = juce::jmin(12000.0, 600.0 + hz * 1.5);
        voice->peak = 0.16f * velocity;
        voice->sustain = 0.10f * velocity;
    }

    void noteOff(int pitch) override
    {
        for (auto& v : voices)
            if (v.on && v.pitch == pitch)
                v.on = false;
    }

    void silence() override
    {
        for (auto& v : voices)
            v = Voice{};
    }

    void render(float* left, float* right, int numSamples) override
    {
        const auto attack = static_cast<float>(1.0 / (0.008 * rate));
        const auto decay = static_cast<float>(1.0 - std::exp(-1.0 / (0.2 * rate)));
        const auto release = static_cast<float>(1.0 - std::exp(-1.0 / (0.07 * rate)));

        for (auto& v : voices)
        {
            if (!v.on && v.level < 1.0e-4f)
                continue;

            for (auto i = 0; i < numSamples; ++i)
            {
                if (v.on && v.attacking)
                {
                    v.level += attack * v.peak;
                    if (v.level >= v.peak) { v.level = v.peak; v.attacking = false; }
                }
                else
                {
                    v.level += ((v.on ? v.sustain : 0.0f) - v.level) * (v.on ? decay : release);
                }

                if ((v.age & 31) == 0)   // the filter closes slowly, so 32 samples is often enough
                {
                    const auto seconds = v.age / rate;
                    const auto cutoff = v.brightTo + (v.brightFrom - v.brightTo) * std::exp(-seconds / 0.25);
                    v.g = std::tan(juce::MathConstants<double>::pi * juce::jmin(cutoff, rate * 0.45) / rate);
                }
                ++v.age;

                const auto input = saw(v.sawPhase, v.sawStep) + square(v.squarePhase, v.squareStep);
                advance(v.sawPhase, v.sawStep);
                advance(v.squarePhase, v.squareStep);

                // State-variable low-pass (trapezoidal), about 3 dB of resonance.
                constexpr auto k = 0.7079;
                const auto a1 = 1.0 / (1.0 + v.g * (v.g + k));
                const auto v3 = input - v.s2;
                const auto v1 = a1 * v.s1 + v.g * a1 * v3;
                const auto v2 = v.s2 + v.g * a1 * v.s1 + v.g * v.g * a1 * v3;
                v.s1 = 2.0 * v1 - v.s1;
                v.s2 = 2.0 * v2 - v.s2;

                const auto out = static_cast<float>(v2) * v.level * 0.8f;
                left[i] += out;
                if (right != left)
                    right[i] += out;
            }
        }
    }

    std::unique_ptr<BuiltInInstrument> fresh() const override { return std::make_unique<ViceKeys>(); }

private:
    struct Voice
    {
        int pitch = -1;
        float velocity = 0.0f, level = 0.0f, peak = 0.0f, sustain = 0.0f;
        bool on = false, attacking = true;
        juce::int64 age = 0;
        double sawPhase = 0.0, sawStep = 0.0, squarePhase = 0.0, squareStep = 0.0;
        double brightFrom = 0.0, brightTo = 0.0, g = 0.0, s1 = 0.0, s2 = 0.0;
    };

    static void advance(double& phase, double step)
    {
        phase += step;
        if (phase >= 1.0)
            phase -= 1.0;
    }

    // PolyBLEP: rounds each jump in the wave so it doesn't alias.
    static double blep(double t, double step)
    {
        if (t < step) { t /= step; return t + t - t * t - 1.0; }
        if (t > 1.0 - step) { t = (t - 1.0) / step; return t * t + t + t + 1.0; }
        return 0.0;
    }
    static double saw(double phase, double step) { return 2.0 * phase - 1.0 - blep(phase, step); }
    static double square(double phase, double step)
    {
        const auto half = phase + 0.5 >= 1.0 ? phase - 0.5 : phase + 0.5;
        return (phase < 0.5 ? 1.0 : -1.0) + blep(phase, step) - blep(half, step);
    }

    double rate = 48000.0;
    std::array<Voice, 24> voices;
};

class Sampler final : public BuiltInInstrument
{
public:
    explicit Sampler(SourcePtr soundIn) : sound(std::move(soundIn)) {}

    void prepare(double) override { silence(); }

    void noteOn(int pitch, float velocity) override
    {
        auto* voice = &voices[0];
        for (auto& v : voices)
        {
            if (!v.playing) { voice = &v; break; }
            if (v.position > voice->position) voice = &v;
        }
        // 0.8 is the normal hit, so a plain step plays the sample at its own level.
        *voice = Voice{ true, 0.0, std::pow(2.0, (pitch - 60) / 12.0), velocity / 0.8f };
    }

    void noteOff(int) override {}

    void silence() override
    {
        for (auto& v : voices)
            v.playing = false;
    }

    void render(float* left, float* right, int numSamples) override
    {
        if (sound == nullptr || sound->audio == nullptr)
            return;
        const auto& audio = *sound->audio;
        const auto length = audio.getNumSamples();
        const auto* inLeft = audio.getReadPointer(0);
        const auto* inRight = audio.getReadPointer(audio.getNumChannels() > 1 ? 1 : 0);

        for (auto& v : voices)
        {
            for (auto i = 0; i < numSamples && v.playing; ++i)
            {
                const auto index = static_cast<int>(v.position);
                if (index >= length)
                {
                    v.playing = false;
                    break;
                }
                const auto next = juce::jmin(index + 1, length - 1);
                const auto frac = static_cast<float>(v.position - index);
                left[i] += v.gain * (inLeft[index] + frac * (inLeft[next] - inLeft[index]));
                if (right != left)
                    right[i] += v.gain * (inRight[index] + frac * (inRight[next] - inRight[index]));
                v.position += v.speed;
            }
        }
    }

    std::unique_ptr<BuiltInInstrument> fresh() const override { return std::make_unique<Sampler>(sound); }

private:
    struct Voice
    {
        bool playing = false;
        double position = 0.0, speed = 1.0;
        float gain = 1.0f;
    };

    SourcePtr sound;
    std::array<Voice, 16> voices;
};
}

std::unique_ptr<BuiltInInstrument> makeViceKeys() { return std::make_unique<ViceKeys>(); }
std::unique_ptr<BuiltInInstrument> makeSampler(SourcePtr sound) { return std::make_unique<Sampler>(std::move(sound)); }

const std::vector<KitSound>& soundKit()
{
    static const std::vector<KitSound> kit{
        { "808-deep", "808 Deep", "808s" },      { "808-punch", "808 Punch", "808s" },
        { "808-dirty", "808 Dirty", "808s" },    { "808-long", "808 Long", "808s" },
        { "808-short", "808 Short", "808s" },
        { "kick", "Kick", "Kicks" },             { "kick-hard", "Kick Hard", "Kicks" },
        { "kick-round", "Kick Round", "Kicks" },
        { "snare", "Snare", "Snares" },          { "snare-crack", "Snare Crack", "Snares" },
        { "snare-fat", "Snare Fat", "Snares" },  { "rim", "Rim", "Snares" },
        { "clap", "Clap", "Claps" },             { "clap-tight", "Clap Tight", "Claps" },
        { "clap-big", "Clap Big", "Claps" },
        { "hat", "Hat", "Hats" },                { "hat-tight", "Hat Tight", "Hats" },
        { "hat-metal", "Hat Metal", "Hats" },    { "hat-open", "Hat Open", "Hats" },
        { "cowbell", "Cowbell", "Perc" },        { "tom", "Tom", "Perc" },
    };
    return kit;
}

// The original four. Songs already use them, so they must keep sounding the same.
static juce::AudioBuffer<float> makeFirstDrum(const juce::String& name, double rate)
{
    const auto seconds = name == "kick" ? 0.45 : name == "hat" ? 0.09 : 0.28;
    const auto length = static_cast<int>(seconds * rate);
    juce::AudioBuffer<float> out(1, length);
    juce::Random random(name.hashCode());
    constexpr auto tau = juce::MathConstants<double>::twoPi;
    auto last = 0.0, smooth = 0.0;

    for (auto i = 0; i < length; ++i)
    {
        const auto t = i / rate;
        const auto white = random.nextDouble() * 2.0 - 1.0;
        const auto bright = white - last;   // a one-step difference keeps the fizz, drops the rumble
        last = white;
        auto v = 0.0;

        if (name == "kick")
            v = 0.9 * std::sin(tau * (48.0 * t + 9.0 * (1.0 - std::exp(-t * 28.0)))) * std::exp(-t * 9.0) * juce::jmin(1.0, t * 2000.0);
        else if (name == "hat")
            v = 0.28 * bright * std::exp(-t * 70.0);
        else if (name == "clap")
        {
            auto burst = 0.0;
            for (auto k = 0; k < 4; ++k)
                if (t >= k * 0.011)
                    burst = std::exp(-(t - k * 0.011) * (k < 3 ? 220.0 : 24.0));
            smooth += 0.35 * (bright - smooth);
            v = 0.7 * smooth * burst;
        }
        else   // snare
            v = (0.42 * white + 0.4 * std::sin(tau * 190.0 * t)) * std::exp(-t * 19.0);

        out.setSample(0, i, static_cast<float>(v * juce::jmin(1.0, (length - i) / (0.005 * rate))));
    }
    return out;
}
namespace
{
// A sine that starts high and falls to its note: the body of every 808, kick and tom.
struct Boom
{
    double hz, drop, fall;     // the note, how far above it starts (Hz), how fast it falls
    double decay, seconds;     // time constant of the tail, whole length
    double drive, click;       // saturation, and the tick at the front
};

juce::AudioBuffer<float> makeBoom(const Boom& b, double rate, juce::Random& random)
{
    juce::AudioBuffer<float> out(1, static_cast<int>(b.seconds * rate));
    for (auto i = 0; i < out.getNumSamples(); ++i)
    {
        const auto t = i / rate;
        const auto phase = juce::MathConstants<double>::twoPi * (b.hz * t + b.drop / b.fall * (1.0 - std::exp(-t * b.fall)));
        // The second harmonic keeps low notes audible on small speakers.
        const auto body = (std::sin(phase) + 0.12 * std::sin(2.0 * phase)) * std::exp(-t / b.decay) * juce::jmin(1.0, t * 1000.0);
        const auto tick = b.click * (random.nextDouble() * 2.0 - 1.0) * std::exp(-t * 700.0);
        out.setSample(0, i, static_cast<float>(std::tanh(b.drive * body) + tick));
    }
    return out;
}

// Noise and tones with their own decays: snares, claps, hats and small percussion.
struct Hit
{
    double seconds;
    double noise, noiseFall;       // level, and decay per second
    double brightness;             // 0 = plain noise, 1 = only the top end
    double tone, toneHz, toneFall;
    int bursts;                    // claps: how many hands before the tail
    double metal;                  // six clashing square waves, like an analogue hat
};

juce::AudioBuffer<float> makeHit(const Hit& h, double rate, juce::Random& random)
{
    static constexpr double partials[] = { 3170.0, 4120.0, 4730.0, 5390.0, 6260.0, 8110.0 };
    juce::AudioBuffer<float> out(1, static_cast<int>(h.seconds * rate));
    auto last = 0.0, lastMetal = 0.0;
    for (auto i = 0; i < out.getNumSamples(); ++i)
    {
        const auto t = i / rate;
        const auto white = random.nextDouble() * 2.0 - 1.0;
        const auto fizz = white - h.brightness * last;
        last = white;

        auto envelope = std::exp(-t * h.noiseFall);
        if (h.bursts > 0)
        {
            envelope = 0.0;
            for (auto k = 0; k <= h.bursts; ++k)
                if (const auto since = t - k * 0.010; since >= 0.0)
                    envelope = std::exp(-since * (k < h.bursts ? 240.0 : h.noiseFall));
        }

        auto v = h.noise * fizz * envelope;
        v += h.tone * std::sin(juce::MathConstants<double>::twoPi * (h.toneHz * t + 0.35 * (1.0 - std::exp(-t * 90.0)))) * std::exp(-t * h.toneFall);
        if (h.metal > 0.0)
        {
            auto clash = 0.0;
            for (const auto hz : partials)
                clash += std::fmod(hz * t, 1.0) < 0.5 ? 1.0 : -1.0;
            v += h.metal * (clash - lastMetal) / 6.0 * std::exp(-t * h.noiseFall);
            lastMetal = clash;
        }
        out.setSample(0, i, static_cast<float>(v));
    }
    return out;
}

// Two square waves a rough fifth apart.
juce::AudioBuffer<float> makeCowbell(double rate)
{
    juce::AudioBuffer<float> out(1, static_cast<int>(0.35 * rate));
    for (auto i = 0; i < out.getNumSamples(); ++i)
    {
        const auto t = i / rate;
        const auto square = [t](double hz) { return std::tanh(4.0 * std::sin(juce::MathConstants<double>::twoPi * hz * t)); };
        out.setSample(0, i, static_cast<float>((square(540.0) + square(800.0)) * (0.7 * std::exp(-t * 45.0) + 0.3 * std::exp(-t * 11.0))));
    }
    return out;
}
}

juce::AudioBuffer<float> makeDrum(const juce::String& id, double rate)
{
    if (juce::StringArray{ "kick", "clap", "hat", "snare" }.contains(id))
        return makeFirstDrum(id, rate);

    constexpr auto c1 = 32.703196;   // 808s: C5 plays C1, which is where 808 lines live
    juce::Random random(id.hashCode());
    juce::AudioBuffer<float> out;
    auto peak = 0.8f;

    if      (id == "808-deep")   { out = makeBoom({ c1, 60.0, 45.0, 0.55, 2.4, 1.3, 0.0 }, rate, random); peak = 0.9f; }
    else if (id == "808-punch")  { out = makeBoom({ c1, 190.0, 38.0, 0.42, 1.8, 2.2, 0.25 }, rate, random); peak = 0.9f; }
    else if (id == "808-dirty")  { out = makeBoom({ c1, 120.0, 40.0, 0.55, 2.6, 7.0, 0.15 }, rate, random); peak = 0.8f; }
    else if (id == "808-long")   { out = makeBoom({ c1, 80.0, 42.0, 1.1, 4.5, 2.0, 0.0 }, rate, random); peak = 0.9f; }
    else if (id == "808-short")  { out = makeBoom({ c1, 150.0, 42.0, 0.16, 0.8, 2.5, 0.2 }, rate, random); peak = 0.9f; }
    else if (id == "kick-hard")  { out = makeBoom({ 50.0, 420.0, 55.0, 0.09, 0.4, 3.0, 0.5 }, rate, random); peak = 0.9f; }
    else if (id == "kick-round") { out = makeBoom({ 45.0, 130.0, 32.0, 0.14, 0.55, 1.2, 0.0 }, rate, random); peak = 0.9f; }
    else if (id == "tom")        { out = makeBoom({ 98.0, 70.0, 22.0, 0.13, 0.5, 1.4, 0.1 }, rate, random); peak = 0.75f; }
    //                              seconds noise fall  bright tone  hz     fall  bursts metal
    else if (id == "snare-crack")  out = makeHit({ 0.24, 0.55, 24.0, 0.6, 0.35, 235.0, 34.0, 0, 0.0 }, rate, random);
    else if (id == "snare-fat")    out = makeHit({ 0.38, 0.40, 13.0, 0.2, 0.60, 165.0, 17.0, 0, 0.0 }, rate, random);
    else if (id == "rim")        { out = makeHit({ 0.09, 0.15, 150.0, 0.8, 0.80, 1720.0, 75.0, 0, 0.0 }, rate, random); peak = 0.6f; }
    else if (id == "clap-tight") { out = makeHit({ 0.17, 0.60, 42.0, 0.7, 0.0, 0.0, 1.0, 2, 0.0 }, rate, random); peak = 0.7f; }
    else if (id == "clap-big")   { out = makeHit({ 0.50, 0.60, 11.0, 0.5, 0.0, 0.0, 1.0, 4, 0.0 }, rate, random); peak = 0.7f; }
    else if (id == "hat-tight")  { out = makeHit({ 0.05, 0.40, 130.0, 1.0, 0.0, 0.0, 1.0, 0, 0.1 }, rate, random); peak = 0.4f; }
    else if (id == "hat-metal")  { out = makeHit({ 0.11, 0.12, 55.0, 1.0, 0.0, 0.0, 1.0, 0, 0.6 }, rate, random); peak = 0.4f; }
    else if (id == "hat-open")   { out = makeHit({ 0.60, 0.30, 9.0, 1.0, 0.0, 0.0, 1.0, 0, 0.35 }, rate, random); peak = 0.4f; }
    else if (id == "cowbell")    { out = makeCowbell(rate); peak = 0.5f; }
    else return {};

    const auto length = out.getNumSamples(), tail = juce::jmin(length, static_cast<int>(0.02 * rate));
    out.applyGainRamp(length - tail, tail, 1.0f, 0.0f);
    out.applyGain(peak / juce::jmax(1.0e-6f, out.getMagnitude(0, length)));
    return out;
}
}
