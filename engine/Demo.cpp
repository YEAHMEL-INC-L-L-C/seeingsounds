#include "Demo.h"

#include <array>
#include <cmath>

namespace seeing_sounds
{
namespace
{
constexpr double tau = juce::MathConstants<double>::twoPi;
constexpr double beat = 60.0 / 90.0;

double jsRound(double x) { return std::floor(x + 0.5); }
double hz(double midi) { return 440.0 * std::pow(2.0, (midi - 69.0) / 12.0); }

struct Song
{
    explicit Song(double sampleRate) : fs(sampleRate), length(static_cast<int>(jsRound(sampleRate * beat * 32))) {}

    // Calls f(sampleIndex, secondsIntoNote) for each sample of a note that starts
    // `at` beats in and lasts `seconds`.
    template <typename F>
    void note(double at, double seconds, F&& f) const
    {
        const auto start = static_cast<int>(jsRound(at * beat * fs));
        const auto count = static_cast<int>(jsRound(seconds * fs));
        for (auto i = 0; i < count && start + i < length; ++i)
            f(start + i, i / fs);
    }

    // A stereo track, scaled by 0.7 at the end like the original.
    template <typename F>
    juce::AudioBuffer<float> make(F&& fill) const
    {
        juce::AudioBuffer<float> buffer(2, length);
        buffer.clear();
        auto* L = buffer.getWritePointer(0);
        auto* R = buffer.getWritePointer(1);
        auto add = [](float* channel, int i, double v) { channel[i] = static_cast<float>(channel[i] + v); };
        fill(L, R, add);
        for (auto i = 0; i < length; ++i)
        {
            L[i] = static_cast<float>(L[i] * 0.7);
            R[i] = static_cast<float>(R[i] * 0.7);
        }
        return buffer;
    }

    double fs;
    int length;
};
}

TrackList makeDemoTracks(double fs)
{
    const Song song(fs);
    std::int64_t seed = 7;
    auto rnd = [&seed] { seed = seed * 16807 % 2147483647; return static_cast<double>(seed) / 1073741823.5 - 1.0; };

    const std::array<int, 4> roots{ 37, 33, 40, 35 };
    const std::array<std::array<int, 4>, 4> chords{ { { 61, 64, 68, 71 }, { 57, 61, 64, 68 }, { 64, 68, 71, 75 }, { 59, 63, 66, 69 } } };

    auto drums = song.make([&](float* L, float* R, auto add)
    {
        for (auto b = 0; b < 32; ++b)
        {
            if (b % 4 == 0 || b % 8 == 6)
                song.note(b, 0.35, [&](int i, double t)
                {
                    const auto v = 0.62 * std::sin(tau * (48 * t + 9 * (1 - std::exp(-t * 28)))) * std::exp(-t * 11);
                    add(L, i, v);
                    add(R, i, v);
                });
            if (b % 4 == 2)
                song.note(b, 0.24, [&](int i, double t)
                {
                    const auto e = std::exp(-t * 19);
                    const auto l = (0.26 * rnd() + 0.2 * std::sin(tau * 190 * t)) * e;
                    add(L, i, l);
                    const auto r = (0.26 * rnd() + 0.2 * std::sin(tau * 190 * t)) * e;
                    add(R, i, r);
                });
            const auto hats = b % 8 == 7 ? 6 : 2;
            for (auto h = 0; h < hats; ++h)
            {
                double previous = 0.0;
                song.note(b + static_cast<double>(h) / hats, 0.06, [&](int i, double t)
                {
                    const auto n = rnd();
                    const auto v = (n - previous) * 0.085 * std::exp(-t * 75);
                    previous = n;
                    add(L, i, v * 0.7);
                    add(R, i, v);
                });
            }
        }
    });

    auto bass = song.make([&](float* L, float* R, auto add)
    {
        for (auto k = 0; k < 8; ++k)
            for (const auto& [offset, length] : { std::pair{ 0.0, 1.5 }, std::pair{ 2.5, 0.9 } })
                song.note(k * 4 + offset, length, [&, d = length](int i, double t)
                {
                    const auto v = 0.4 * std::tanh(1.7 * std::sin(tau * hz(roots[static_cast<size_t>(k % 4)]) * t)) * std::exp(-t * 1.5)
                                 * std::min(1.0, t * 200) * std::min(1.0, (d - t) * 60);
                    add(L, i, v);
                    add(R, i, v);
                });
    });

    auto keys = song.make([&](float* L, float* R, auto add)
    {
        for (auto k = 0; k < 8; ++k)
            for (auto j = 0; j < 4; ++j)
            {
                const auto f = hz(chords[static_cast<size_t>(k % 4)][static_cast<size_t>(j)]);
                song.note(k * 4, beat * 4, [&, j, f](int i, double t)
                {
                    const auto e = 0.055 * std::min(1.0, t * 6) * std::min(1.0, (beat * 4 - t) * 8);
                    for (auto h = 1; h < 6; ++h)
                    {
                        add(L, i, e / h * std::sin(tau * f * h * 0.9985 * t + j));
                        add(R, i, e / h * std::sin(tau * f * h * 1.0015 * t + j * 2));
                    }
                });
            }
    });

    auto lead = song.make([&](float* L, float* R, auto add)
    {
        const std::array<int, 8> melody{ 73, 76, 80, 78, 76, 73, 71, 73 };
        for (auto q = 0; q < 8; ++q)
            for (auto r = 0; r < 2; ++r)
                for (auto j = 0; j < 3; ++j)
                {
                    if (r == 0 && q < 4)
                        continue;   // the first half plays only the second four notes
                    const auto f = hz(melody[static_cast<size_t>(q)]);
                    song.note(16 * r + q * 2 + j * 0.75, 0.9, [&, j, f](int i, double t)
                    {
                        const auto v = 0.12 * std::pow(0.45, j) * (std::sin(tau * f * t) + 0.35 * std::sin(tau * 2 * f * t))
                                     * std::exp(-t * 4.5) * std::min(1.0, t * 150);
                        add(L, i, v * (j % 2 ? 0.3 : 1.0));
                        add(R, i, v * (j % 2 ? 1.0 : 0.5));
                    });
                }
    });

    TrackList tracks;
    tracks.push_back(AudioEngine::makeTrack("Drums", std::move(drums), fs, fs));
    tracks.push_back(AudioEngine::makeTrack("808", std::move(bass), fs, fs));
    tracks.push_back(AudioEngine::makeTrack("Keys", std::move(keys), fs, fs));
    tracks.push_back(AudioEngine::makeTrack("Lead", std::move(lead), fs, fs));
    return tracks;
}
}
