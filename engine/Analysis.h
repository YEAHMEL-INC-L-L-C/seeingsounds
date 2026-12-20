#pragma once

#include <JuceHeader.h>

#include <cstdint>
#include <functional>
#include <vector>

namespace seeing_sounds
{
// Measurements of a finished mix, the same maths as the worker in ui/engine.js:
// loudness per ITU-R BS.1770-4 / EBU R128, true peak (4x oversampled) and a
// spectrogram image for the timeline.
struct MixAnalysis
{
    std::vector<float> momentary;   // LUFS every 100 ms, 400 ms window (-inf until the window fills)
    std::vector<float> shortTerm;   // LUFS every 100 ms, 3 s window
    double integrated = 0.0;        // LUFS, gated; -inf for silence
    double range = 0.0;             // LU (loudness range); NaN when the song is too short
    double truePeak = 0.0;          // dBTP
    int spectrogramWidth = 0, spectrogramHeight = 0;
    std::vector<std::uint8_t> spectrogram;   // row-major, top row = 20 kHz, 0..255
    double milliseconds = 0.0;
    bool cancelled = false;
};

// mix: two channels. shouldStop is polled between stages so a newer edit can cancel.
MixAnalysis analyseMix(const juce::AudioBuffer<float>& mix, double sampleRate,
                       const std::function<bool()>& shouldStop = {});
}
