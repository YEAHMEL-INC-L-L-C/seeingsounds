#pragma once

#include <JuceHeader.h>

#include <array>
#include <memory>
#include <vector>

namespace seeing_sounds
{
using AudioPtr = std::shared_ptr<const juce::AudioBuffer<float>>;

// A piece of audio the song can use: an imported file, a recorded take or a built-in
// drum. It never changes after it's made, so any number of clips can share it.
struct Source
{
    int id = 0;
    juce::String name;
    juce::File file;             // empty for built-in sounds
    juce::String builtIn;        // "kick", "clap", "hat", "snare" or empty
    AudioPtr original;           // as decoded, at originalRate
    double originalRate = 0.0;
    AudioPtr audio;              // at the engine rate (the same buffer if rates match)
};
using SourcePtr = std::shared_ptr<const Source>;

// The instruments that come with the app, for channels without a plug-in.
// noteOn / noteOff / render run on the audio thread and never allocate.
class BuiltInInstrument
{
public:
    virtual ~BuiltInInstrument() = default;
    virtual void prepare(double sampleRate) = 0;
    virtual void noteOn(int pitch, float velocity) = 0;
    virtual void noteOff(int pitch) = 0;
    virtual void silence() = 0;                                        // stop now
    virtual void render(float* left, float* right, int numSamples) = 0; // adds its sound
    virtual std::unique_ptr<BuiltInInstrument> fresh() const = 0;       // same sound, nothing playing

    // Prepares it, unless it's already running at this rate (so a live one isn't disturbed).
    void ready(double sampleRate)
    {
        if (!juce::approximatelyEqual(sampleRate, readyRate))
        {
            readyRate = sampleRate;
            prepare(sampleRate);
        }
    }

    // Plays a block, splitting it at each MIDI event so notes start on their sample.
    void process(juce::AudioBuffer<float>& buffer, const juce::MidiBuffer& midi, int numSamples);

private:
    double readyRate = 0.0;
};

// "Vice Keys", the synth from the Studio piano roll: a saw and a detuned square an
// octave down, through a resonant low-pass that closes after the attack.
std::unique_ptr<BuiltInInstrument> makeViceKeys();

// Plays one sound. C5 (MIDI 60) is its natural pitch; a hit always rings to its end.
std::unique_ptr<BuiltInInstrument> makeSampler(SourcePtr sound);

// The drums that come with the app. They're made in code, so there are no sample files
// to ship. The 808s are tuned to C, so C5 in the piano roll plays a C.
struct KitSound
{
    const char* id;       // what songs save, so never rename one
    const char* name;
    const char* group;    // "808s", "Kicks", "Snares", "Claps", "Hats" or "Perc"
};
const std::vector<KitSound>& soundKit();
juce::AudioBuffer<float> makeDrum(const juce::String& id, double sampleRate);
}
