#pragma once

#include <JuceHeader.h>

#include "Instruments.h"

#include <array>
#include <atomic>
#include <functional>
#include <memory>
#include <vector>

namespace seeing_sounds
{
// The Chopper: 32 pads that each play a piece of one sample. Time and pitch are
// separate, and the sample can be heard as four stems that you mix while it plays.
// All of it is plain maths: the same sample always gives the same answer.

// ---- what's in the sample ----
struct Onset
{
    double at = 0.0;                    // seconds: right where the hit starts
    float strength = 0.0f;              // 0..1
    std::array<float, 20> sound{};      // 12 notes + 8 bands, to tell one hit from another
};

struct SampleInfo
{
    double bpm = 0.0;                   // 0 = no steady beat found
    double beat = 0.0;                  // seconds to the first beat
    double bpmConfidence = 0.0;         // 0..1
    int key = -1;                       // 0..11 = C..B major, 12..23 = C..B minor, -1 = none
    double keyConfidence = 0.0;         // 0..1
    std::vector<Onset> onsets;          // in time order
};
SampleInfo analyseSample(const juce::AudioBuffer<float>& audio, double sampleRate);

// Chooses `count` hits worth chopping: strong ones that don't all sound the same.
// `round` 0 is the best set, 1 the next best and so on. Skips anything near `keep`.
// Returns seconds, in time order.
std::vector<double> pickChops(const SampleInfo& info, int count, int round, const std::vector<double>& keep = {});

// ---- stems ----
// Three stems are stored; melody is whatever is left of the original, so the four
// always add up to exactly the sample you started with.
struct StemSet
{
    AudioPtr vocals, bass, drums;       // same length and rate as the sample
    bool ai = false;                    // from the local AI model, not the quick split
};
using StemSetPtr = std::shared_ptr<const StemSet>;

// Quick split: no AI. Drums are what's short in time, bass is what's steady and low,
// vocals are what's steady and in the middle of the stereo picture. It's instant and
// rough. Slow enough to need a background thread; null if `progress` returns false.
StemSetPtr splitQuick(const juce::AudioBuffer<float>& audio, double sampleRate, const std::function<bool(double)>& progress = {});

// ---- the instrument ----
struct ChopPad
{
    bool used = false, reverse = false, gate = false;   // gate: stops when you let go
    juce::int64 from = 0, to = 0;       // samples
    float semitones = 0.0f, gain = 1.0f, pan = 0.0f;
    double speed = 1.0;                 // on top of the sample's own speed
};

struct ChopSettings
{
    static constexpr int padCount = 32, firstNote = 36;   // pad 1 is C3 (MIDI 36), as on an MPC
    std::array<ChopPad, padCount> pads{};
    double speed = 1.0;                 // 2 = twice as fast; pitch stays put
    float semitones = 0.0f;             // speed stays put
    bool vinyl = false;                 // speed and pitch move together, like a record
    bool poly = false;                  // off: each chop cuts off the last one
    bool keys = false;                  // the selected pad across the whole keyboard, C5 = as is
    int selected = 0;
    std::array<float, 4> stems{ 1.0f, 1.0f, 1.0f, 1.0f };   // vocals, melody, bass, drums
};

class Chopper final : public BuiltInInstrument
{
public:
    explicit Chopper(SourcePtr sound);
    ~Chopper() override;

    // Message thread. Both take effect while pads are playing.
    void setSettings(const ChopSettings& settings);
    void setStems(StemSetPtr stems);

    // What's playing, for the page: the newest pad and where it is in the sample.
    struct Now { int pad = -1; double seconds = 0.0; };
    Now getNow() const noexcept;

    void prepare(double sampleRate) override;
    void noteOn(int pitch, float velocity) override;
    void noteOff(int pitch) override;
    void silence() override;
    void render(float* left, float* right, int numSamples) override;
    std::unique_ptr<BuiltInInstrument> fresh() const override;

private:
    struct Voice;
    struct Workspace;
    void nextFrame(Voice& voice);
    void fetch(const Voice& voice, double from, double step, float* left, float* right, int count);

    SourcePtr sound;
    mutable juce::SpinLock lock;        // held for one render; the message thread only swaps under it
    ChopSettings settings;
    StemSetPtr stems;
    std::vector<Voice> voices;
    std::unique_ptr<Workspace> work;
    juce::int64 counter = 0;
    std::atomic<int> nowPad{ -1 };
    std::atomic<double> nowAt{ 0.0 };
};
}
