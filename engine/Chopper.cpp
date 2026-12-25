#include "Chopper.h"

#include <algorithm>
#include <cmath>
#include <complex>
#include <numeric>

namespace seeing_sounds
{
namespace
{
using Complex = std::complex<float>;

float power(Complex z) { return z.real() * z.real() + z.imag() * z.imag(); }

// (a + ib)(c + id) without the infinity checks std::complex does.
Complex times(Complex a, Complex b)
{
    return { a.real() * b.real() - a.imag() * b.imag(), a.real() * b.imag() + a.imag() * b.real() };
}

// A plain radix-2 FFT. Nothing is allocated after it's made.
class Fft
{
public:
    explicit Fft(int sizeIn) : size(sizeIn), twiddles(static_cast<size_t>(sizeIn / 2)), order(static_cast<size_t>(sizeIn))
    {
        for (auto i = 0; i < size / 2; ++i)
        {
            const auto angle = -juce::MathConstants<double>::twoPi * i / size;
            twiddles[static_cast<size_t>(i)] = { static_cast<float>(std::cos(angle)), static_cast<float>(std::sin(angle)) };
        }
        for (auto i = 1, j = 0; i < size; ++i)
        {
            auto bit = size >> 1;
            for (; (j & bit) != 0; bit >>= 1)
                j ^= bit;
            j ^= bit;
            order[static_cast<size_t>(i)] = j;
        }
    }

    void forward(Complex* x) const
    {
        for (auto i = 0; i < size; ++i)
            if (const auto j = order[static_cast<size_t>(i)]; i < j)
                std::swap(x[i], x[j]);
        for (auto half = 1; half < size; half *= 2)
        {
            const auto stride = size / (2 * half);
            for (auto block = 0; block < size; block += 2 * half)
                for (auto k = 0; k < half; ++k)
                {
                    const auto odd = times(x[block + k + half], twiddles[static_cast<size_t>(k * stride)]);
                    x[block + k + half] = x[block + k] - odd;
                    x[block + k] += odd;
                }
        }
    }

    void inverse(Complex* x) const
    {
        for (auto i = 0; i < size; ++i)
            x[i] = std::conj(x[i]);
        forward(x);
        const auto scale = 1.0f / static_cast<float>(size);
        for (auto i = 0; i < size; ++i)
            x[i] = std::conj(x[i]) * scale;
    }

    const int size;

private:
    std::vector<Complex> twiddles;
    std::vector<int> order;
};

std::vector<float> hann(int size)
{
    std::vector<float> w(static_cast<size_t>(size));
    for (auto i = 0; i < size; ++i)
        w[static_cast<size_t>(i)] = static_cast<float>(0.5 - 0.5 * std::cos(juce::MathConstants<double>::twoPi * i / size));
    return w;
}

int sizeFor(double rate, int at48k)     // the same stretch of time at any rate
{
    auto size = at48k;
    while (size * 48000.0 < at48k * rate * 0.75)
        size *= 2;
    return size;
}
}

// ---------------------------------------------------------------------------------
// Tempo, key and hits
// ---------------------------------------------------------------------------------
SampleInfo analyseSample(const juce::AudioBuffer<float>& audio, double rate)
{
    SampleInfo info;
    const auto length = audio.getNumSamples();
    if (length < static_cast<int>(rate * 0.1))
        return info;

    std::vector<float> mono(static_cast<size_t>(length), 0.0f);
    for (auto c = 0; c < audio.getNumChannels(); ++c)
        juce::FloatVectorOperations::addWithMultiply(mono.data(), audio.getReadPointer(c), 1.0f / static_cast<float>(audio.getNumChannels()), length);
    auto sample = [&](juce::int64 i) { return i >= 0 && i < length ? mono[static_cast<size_t>(i)] : 0.0f; };

    // How much new sound arrives in each of 24 bands, 200 times a second.
    constexpr auto bands = 24;
    constexpr auto fps = 200.0;
    const Fft fft(sizeFor(rate, 1024));
    const auto window = hann(fft.size);
    const auto frames = static_cast<int>(length / rate * fps) + 1;
    std::array<int, bands + 1> edges;
    for (auto b = 0; b <= bands; ++b)
        edges[static_cast<size_t>(b)] = juce::jlimit(1, fft.size / 2, juce::roundToInt(40.0 * std::pow(14000.0 / 40.0, b / static_cast<double>(bands)) * fft.size / rate));

    std::vector<Complex> x(static_cast<size_t>(fft.size));
    std::vector<float> flux(static_cast<size_t>(frames)), low(static_cast<size_t>(frames));
    std::vector<std::array<float, bands>> levels(static_cast<size_t>(frames));
    for (auto f = 0; f < frames; ++f)
    {
        const auto start = std::llround(f / fps * rate) - fft.size / 2;
        for (auto i = 0; i < fft.size; ++i)
            x[static_cast<size_t>(i)] = sample(start + i) * window[static_cast<size_t>(i)];
        fft.forward(x.data());
        auto& now = levels[static_cast<size_t>(f)];
        for (size_t b = 0; b < bands; ++b)
        {
            auto sum = 0.0f;
            const auto to = juce::jmax(edges[b] + 1, edges[b + 1]);
            for (auto k = edges[b]; k < to; ++k)
                sum += power(x[static_cast<size_t>(k)]);
            now[b] = std::log1p(200.0f * std::sqrt(sum / static_cast<float>(to - edges[b])) / static_cast<float>(fft.size) * 4.0f);
            if (f >= 2)
            {
                const auto rise = juce::jmax(0.0f, now[b] - levels[static_cast<size_t>(f - 2)][b]);
                flux[static_cast<size_t>(f)] += rise;
                if (b < 7)
                    low[static_cast<size_t>(f)] += rise;
            }
            else if (f == 0)
                flux[0] += now[b];       // a sample cut right on its first hit starts loud
        }
    }

    // Take away the local average, so only the jumps are left.
    auto sharpen = [frames](const std::vector<float>& in)
    {
        constexpr auto reach = 30;
        std::vector<double> total(in.size() + 1, 0.0);
        for (size_t i = 0; i < in.size(); ++i)
            total[i + 1] = total[i] + in[i];
        std::vector<float> out(in.size());
        for (auto i = 0; i < frames; ++i)
        {
            const auto a = juce::jmax(0, i - reach), b = juce::jmin(frames, i + reach + 1);
            out[static_cast<size_t>(i)] = juce::jmax(0.0f, in[static_cast<size_t>(i)] - static_cast<float>((total[static_cast<size_t>(b)] - total[static_cast<size_t>(a)]) / (b - a)));
        }
        return out;
    };
    const auto jumps = sharpen(flux), lowJumps = sharpen(low);

    // ---- hits: peaks in the jumps, then the exact sample where each one starts ----
    const auto loudest = *std::max_element(jumps.begin(), jumps.end());
    if (loudest > 0.05f)
    {
        constexpr auto gap = 12;        // 60 ms
        for (auto f = 0; f < frames; ++f)
        {
            const auto v = jumps[static_cast<size_t>(f)];
            if (v < loudest * 0.08f)
                continue;
            auto best = true;
            for (auto k = juce::jmax(0, f - gap); best && k <= juce::jmin(frames - 1, f + gap); ++k)
                best = k == f || jumps[static_cast<size_t>(k)] < v || (k > f && juce::exactlyEqual(jumps[static_cast<size_t>(k)], v));
            if (!best)
                continue;

            // The biggest jump in short-time energy nearby is the front of the hit.
            constexpr auto step = 32;
            const auto centre = std::llround(f / fps * rate);
            const auto reach = static_cast<int>(rate * 0.03) / step;
            auto energy = [&](juce::int64 from, int count)
            {
                auto sum = 1.0e-9f;
                for (auto i = 0; i < count; ++i)
                    sum += juce::square(sample(from + i));
                return sum / static_cast<float>(count);
            };
            auto at = centre;
            auto most = -1.0f;
            for (auto k = -reach; k <= reach; ++k)
            {
                const auto p = centre + k * step;
                if (p < 0 || p >= length)
                    continue;
                const auto after = energy(p, 192), before = energy(p - 384, 384);
                const auto score = after / (before + 0.02f * after + 1.0e-7f) * std::sqrt(after);
                if (score > most) { most = score; at = p; }
            }
            // Then back up to the nearest quiet point, so the cut doesn't click.
            for (auto i = 0; i < 48 && at > 0; ++i, --at)
                if (sample(at - 1) * sample(at) <= 0.0f)
                    break;

            Onset onset;
            onset.at = static_cast<double>(at) / rate;
            onset.strength = v / loudest;
            const auto later = juce::jmin(frames - 1, f + 8);
            for (size_t b = 0; b < 8; ++b)
                for (size_t k = 0; k < 3; ++k)
                    onset.sound[12 + b] += levels[static_cast<size_t>(later)][b * 3 + k] / 3.0f;
            if (info.onsets.empty() || onset.at - info.onsets.back().at > 0.05)
                info.onsets.push_back(onset);
        }
    }

    // ---- key: which notes ring, against what each key sounds like ----
    {
        const Fft wide(sizeFor(rate, 8192));
        const auto wideWindow = hann(wide.size);
        std::vector<Complex> z(static_cast<size_t>(wide.size));
        auto notesAt = [&](juce::int64 start)
        {
            for (auto i = 0; i < wide.size; ++i)
                z[static_cast<size_t>(i)] = sample(start + i) * wideWindow[static_cast<size_t>(i)];
            wide.forward(z.data());
            std::array<float, 12> notes{};
            const auto first = juce::jmax(2, static_cast<int>(55.0 * wide.size / rate)), last = static_cast<int>(2000.0 * wide.size / rate);
            for (auto k = first; k < last; ++k)
            {
                const auto a = std::sqrt(power(z[static_cast<size_t>(k - 1)])), b = std::sqrt(power(z[static_cast<size_t>(k)])), c = std::sqrt(power(z[static_cast<size_t>(k + 1)]));
                if (b <= a || b < c || b < 1.0e-6f)
                    continue;
                const auto bin = k + 0.5 * (a - c) / juce::jmin(-1.0e-9f, a - 2.0f * b + c);
                const auto note = 69.0 + 12.0 * std::log2(bin * rate / wide.size / 440.0);
                const auto nearest = std::round(note);
                const auto weight = static_cast<float>(std::cos((note - nearest) * juce::MathConstants<double>::pi));
                notes[static_cast<size_t>((static_cast<int>(nearest) % 12 + 12) % 12)] += b * juce::jmax(0.0f, weight);
            }
            return notes;
        };

        std::array<double, 12> total{};
        const auto hop = juce::jmax(wide.size / 2, length / 1500);
        for (juce::int64 start = 0; start < juce::jmax(1, length - wide.size / 2); start += hop)
        {
            const auto notes = notesAt(start);
            const auto sum = std::accumulate(notes.begin(), notes.end(), 0.0f);
            if (sum > 0.5f)              // each moment counts by the square root of its level
                for (size_t n = 0; n < 12; ++n)
                    total[n] += notes[n] / std::sqrt(sum);
        }
        for (auto& onset : info.onsets)
        {
            const auto notes = notesAt(static_cast<juce::int64>(onset.at * rate));
            const auto most = juce::jmax(1.0e-6f, *std::max_element(notes.begin(), notes.end()));
            for (size_t n = 0; n < 12; ++n)
                onset.sound[n] = notes[n] / most;
        }

        // Krumhansl and Kessler's key profiles.
        constexpr std::array<double, 12> major{ 6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88 };
        constexpr std::array<double, 12> minor{ 6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17 };
        auto match = [&total](const std::array<double, 12>& profile, size_t root)
        {
            const auto meanA = std::accumulate(total.begin(), total.end(), 0.0) / 12.0, meanB = std::accumulate(profile.begin(), profile.end(), 0.0) / 12.0;
            auto ab = 0.0, aa = 0.0, bb = 0.0;
            for (size_t n = 0; n < 12; ++n)
            {
                const auto a = total[(n + root) % 12] - meanA, b = profile[n] - meanB;
                ab += a * b; aa += a * a; bb += b * b;
            }
            return aa > 0.0 ? ab / std::sqrt(aa * bb) : 0.0;
        };
        auto best = 0.0, second = 0.0;
        for (auto k = 0; k < 24; ++k)
        {
            const auto score = match(k < 12 ? major : minor, static_cast<size_t>(k % 12));
            if (score > best) { second = best; best = score; info.key = k; }
            else second = juce::jmax(second, score);
        }
        info.keyConfidence = juce::jlimit(0.0, 1.0, best * juce::jmin(1.0, 0.5 + (best - second) * 5.0));
        if (best < 0.35)
            info.key = -1;
    }

    // ---- tempo ----
    if (length < rate * 1.5 || info.onsets.size() < 3)
        return info;

    // First, roughly: at which spacing do the jumps line up with themselves?
    const auto maxLag = juce::jmin(frames - 1, static_cast<int>(fps * 60.0 / 60.0 * 4.0) + 2);
    std::vector<double> self(static_cast<size_t>(maxLag + 1), 0.0);
    for (auto lag = 0; lag <= maxLag; ++lag)
    {
        for (auto i = lag; i < frames; ++i)
            self[static_cast<size_t>(lag)] += jumps[static_cast<size_t>(i)] * jumps[static_cast<size_t>(i - lag)]
                                              + 0.5 * lowJumps[static_cast<size_t>(i)] * lowJumps[static_cast<size_t>(i - lag)];
        self[static_cast<size_t>(lag)] /= frames - lag;
    }
    auto selfAt = [&](double lag)
    {
        // The best within 10 ms, since players aren't machines.
        auto most = 0.0;
        for (auto i = juce::jmax(0, static_cast<int>(lag) - 1); i <= juce::jmin(maxLag, static_cast<int>(lag) + 2); ++i)
            most = juce::jmax(most, self[static_cast<size_t>(i)] * (1.0 - 0.12 * std::abs(i - lag)));
        return most;
    };
    auto rough = 0.0, roughScore = 0.0;
    for (auto bpm = 60.0; bpm <= 200.0; bpm += 0.25)
    {
        const auto lag = fps * 60.0 / bpm;
        auto score = 0.0, weight = 0.0;
        for (const auto& [beats, w] : { std::pair{ 1.0, 1.0 }, { 2.0, 0.9 }, { 4.0, 0.8 }, { 0.5, 0.35 }, { 3.0, 0.2 } })
            if (beats * lag <= maxLag)
            {
                score += w * selfAt(beats * lag);
                weight += w;
            }
        // Most music sits around 100 BPM, so a tie between 70 and 140 needs a nudge.
        score = score / juce::jmax(0.1, weight) * std::exp(-0.5 * juce::square(std::log2(bpm / 112.0) / 0.6));
        if (score > roughScore) { roughScore = score; rough = bpm; }
    }
    if (rough <= 0.0 || self[0] <= 0.0)
        return info;

    // Then finely: the tempo whose beats and eighths land on the most hits over the whole sample.
    auto fit = [&](double bpm)
    {
        auto score = 0.0;
        for (const auto& [per, w] : { std::pair{ 1.0, 1.0 }, { 2.0, 0.7 }, { 4.0, 0.4 } })
        {
            std::complex<double> sum;
            for (const auto& onset : info.onsets)
                sum += std::polar(static_cast<double>(onset.strength), -juce::MathConstants<double>::twoPi * onset.at * per * bpm / 60.0);
            score += w * std::abs(sum);
        }
        return score;
    };
    auto best = rough, bestFit = 0.0;
    const auto seconds = length / rate;
    const auto step = juce::jmin(0.05, 60.0 / seconds / 40.0);
    for (auto bpm = rough * 0.975; bpm <= rough * 1.025; bpm += step)
        if (const auto score = fit(bpm); score > bestFit) { bestFit = score; best = bpm; }
    const auto whole = std::round(best);   // producers use round numbers: take one if it fits as well
    if (std::abs(best - whole) < juce::jmax(0.06, 12.0 / seconds) && fit(whole) > bestFit * 0.97)
        best = whole;
    info.bpm = best;

    // Where the beats fall: the shift that catches the most hits, the low ones most.
    const auto beatFrames = fps * 60.0 / best;
    auto bestShift = 0.0, bestCaught = -1.0;
    for (auto shift = 0.0; shift < beatFrames; shift += 0.5)
    {
        auto caught = 0.0;
        for (auto at = shift; at < frames - 1; at += beatFrames)
        {
            const auto i = static_cast<size_t>(at);
            const auto part = at - std::floor(at);
            caught += (1.0 - part) * (jumps[i] + 1.5 * lowJumps[i]) + part * (jumps[i + 1] + 1.5 * lowJumps[i + 1]);
        }
        if (caught > bestCaught) { bestCaught = caught; bestShift = shift; }
    }
    info.beat = bestShift / fps;
    // Land on the real hits rather than the 5 ms frames.
    const auto period = 60.0 / best;
    auto drift = 0.0, weight = 0.0;
    for (const auto& onset : info.onsets)
    {
        const auto off = std::remainder(onset.at - info.beat, period);
        if (std::abs(off) < 0.03) { drift += off * onset.strength; weight += onset.strength; }
    }
    if (weight > 0.0)
        info.beat += drift / weight;
    while (info.beat >= period - 0.02) info.beat -= period;
    info.beat = juce::jmax(0.0, info.beat);

    auto strengths = 0.0;
    for (const auto& onset : info.onsets)
        strengths += onset.strength;
    info.bpmConfidence = juce::jlimit(0.0, 1.0, bestFit / (2.1 * strengths) * 1.4);
    return info;
}

std::vector<double> pickChops(const SampleInfo& info, int count, int round, const std::vector<double>& keep)
{
    std::vector<const Onset*> left;
    for (const auto& onset : info.onsets)
        if (std::none_of(keep.begin(), keep.end(), [&](double k) { return std::abs(k - onset.at) < 0.04; }))
            left.push_back(&onset);
    count = juce::jlimit(0, static_cast<int>(left.size()), count);
    if (count == 0)
        return {};

    auto alike = [](const Onset& a, const Onset& b)
    {
        auto ab = 0.0f, aa = 1.0e-6f, bb = 1.0e-6f;
        for (size_t i = 0; i < a.sound.size(); ++i)
        {
            ab += a.sound[i] * b.sound[i]; aa += a.sound[i] * a.sound[i]; bb += b.sound[i] * b.sound[i];
        }
        return ab / std::sqrt(aa * bb);
    };
    // Rank them all: each next pick is the strongest one least like those before it.
    const auto beat = info.bpm > 0.0 ? 60.0 / info.bpm : 0.0;
    std::vector<float> worth, closest(left.size(), 0.0f);
    for (const auto* onset : left)
    {
        const auto onBeat = beat > 0.0 && std::abs(std::remainder(onset->at - info.beat, beat)) < 0.035;
        worth.push_back(std::sqrt(onset->strength) * (onBeat ? 1.2f : 1.0f));
    }
    std::vector<const Onset*> ranked;
    std::vector<bool> taken(left.size(), false);
    const auto needed = juce::jmin(static_cast<int>(left.size()), 256);
    while (static_cast<int>(ranked.size()) < needed)
    {
        auto best = left.size();
        auto bestScore = -1.0e9f;
        for (size_t i = 0; i < left.size(); ++i)
            if (const auto score = worth[i] - 1.6f * closest[i]; !taken[i] && score > bestScore) { bestScore = score; best = i; }
        taken[best] = true;
        ranked.push_back(left[best]);
        for (size_t i = 0; i < left.size(); ++i)
            if (!taken[i])
            {
                const auto near = static_cast<float>(juce::jmax(0.0, 1.0 - std::abs(left[i]->at - left[best]->at) / 0.3));
                closest[i] = juce::jmax(closest[i], alike(*left[i], *left[best]), near);
            }
    }
    std::vector<double> times;
    for (auto i = 0; i < count; ++i)
        times.push_back(ranked[static_cast<size_t>((static_cast<juce::int64>(round) * count + i) % static_cast<juce::int64>(ranked.size()))]->at);
    std::sort(times.begin(), times.end());
    times.erase(std::unique(times.begin(), times.end()), times.end());
    return times;
}

// ---------------------------------------------------------------------------------
// Quick stems
// ---------------------------------------------------------------------------------
StemSetPtr splitQuick(const juce::AudioBuffer<float>& audio, double rate, const std::function<bool(double)>& progress)
{
    const auto length = audio.getNumSamples();
    const auto stereo = audio.getNumChannels() > 1;
    const Fft fft(sizeFor(rate, 4096));
    const auto size = fft.size, hop = size / 4, bins = size / 2 + 1;
    const auto window = hann(size);
    constexpr auto around = 8, span = 2 * around + 1;       // frames and bins each median looks at

    std::array<std::shared_ptr<juce::AudioBuffer<float>>, 3> out;   // vocals, bass, drums
    for (auto& o : out)
    {
        o = std::make_shared<juce::AudioBuffer<float>>(stereo ? 2 : 1, length);
        o->clear();
    }

    // Packs left and right into one complex signal, so one FFT does both.
    const auto frames = (length + size) / hop + 1;
    std::vector<std::vector<Complex>> spectra(span, std::vector<Complex>(static_cast<size_t>(size)));
    std::vector<std::vector<float>> loud(span, std::vector<float>(static_cast<size_t>(bins), 0.0f));
    std::vector<Complex> z(static_cast<size_t>(size));
    std::array<std::vector<float>, 3> masks;
    for (auto& m : masks)
        m.resize(static_cast<size_t>(bins));
    std::array<float, span> sorted;
    const auto* left = audio.getReadPointer(0);
    const auto* right = audio.getReadPointer(stereo ? 1 : 0);
    const auto slot = [](int frame) { return static_cast<size_t>(((frame % span) + span) % span); };

    // A sample with nothing to the sides gives no clue where the voice is.
    auto middle = 1.0e-9, sides = 0.0;
    for (auto i = 0; i < length; i += 3)
    {
        middle += juce::square(static_cast<double>(left[i] + right[i]));
        sides += juce::square(static_cast<double>(left[i] - right[i]));
    }
    const auto wide = static_cast<float>(juce::jlimit(0.0, 1.0, (std::sqrt(sides / middle) - 0.02) / 0.08));

    for (auto frame = 0; frame < frames + around; ++frame)
    {
        if (progress && frame % 64 == 0 && !progress(static_cast<double>(frame) / (frames + around)))
            return {};
        auto& x = spectra[slot(frame)];
        auto& level = loud[slot(frame)];
        const auto start = frame * hop - size + hop;
        for (auto i = 0; i < size; ++i)
        {
            const auto p = start + i;
            const auto inside = p >= 0 && p < length;
            x[static_cast<size_t>(i)] = inside ? Complex(left[p], right[p]) * window[static_cast<size_t>(i)] : Complex();
        }
        fft.forward(x.data());
        for (auto k = 0; k < bins; ++k)
            level[static_cast<size_t>(k)] = std::sqrt(0.5f * (power(x[static_cast<size_t>(k)]) + power(x[static_cast<size_t>((size - k) % size)])));

        const auto now = frame - around;                     // the frame in the middle of what's been read
        if (now < 0)
            continue;
        const auto& centre = spectra[slot(now)];
        const auto& mag = loud[slot(now)];
        for (auto k = 0; k < bins; ++k)
        {
            const auto n = static_cast<size_t>(k);
            for (size_t t = 0; t < span; ++t)
                sorted[t] = loud[t][n];
            std::nth_element(sorted.begin(), sorted.begin() + around, sorted.end());
            const auto steady = sorted[around] * sorted[around];
            for (auto j = -around; j <= around; ++j)
                sorted[static_cast<size_t>(j + around)] = mag[static_cast<size_t>(juce::jlimit(0, bins - 1, k + j))];
            std::nth_element(sorted.begin(), sorted.begin() + around, sorted.end());
            const auto sudden = sorted[around] * sorted[around];
            const auto drums = sudden / (steady + sudden + 1.0e-12f), rest = 1.0f - drums;

            const auto hz = static_cast<float>(k * rate / size);
            const auto bass = juce::jlimit(0.0f, 1.0f, (320.0f - hz) / 140.0f);
            // How alike left and right are at this pitch: 1 = dead centre.
            const auto a = centre[n], b = std::conj(centre[static_cast<size_t>((size - k) % size)]);
            const auto l = (a + b) * 0.5f, r = times(a - b, { 0.0f, -0.5f });
            const auto mid = power(l + r), side = power(l - r);
            const auto central = juce::jmax(0.0f, 1.0f - 6.0f * side / (mid + 1.0e-12f));
            const auto voice = juce::jlimit(0.0f, 1.0f, (hz - 180.0f) / 140.0f) * juce::jlimit(0.0f, 1.0f, (11000.0f - hz) / 3000.0f);
            masks[0][n] = rest * (1.0f - bass) * central * voice * wide;
            masks[1][n] = rest * bass;
            masks[2][n] = drums;
        }

        const auto writeAt = now * hop - size + hop;
        for (size_t s = 0; s < 3; ++s)
        {
            for (auto k = 0; k < bins; ++k)
            {
                const auto n = static_cast<size_t>(k), mirror = static_cast<size_t>((size - k) % size);
                z[n] = centre[n] * masks[s][n];
                z[mirror] = centre[mirror] * masks[s][n];
            }
            fft.inverse(z.data());
            for (auto i = 0; i < size; ++i)
                if (const auto p = writeAt + i; p >= 0 && p < length)
                {
                    const auto w = window[static_cast<size_t>(i)] / 1.5f;
                    out[s]->getWritePointer(0)[p] += z[static_cast<size_t>(i)].real() * w;
                    if (stereo)
                        out[s]->getWritePointer(1)[p] += z[static_cast<size_t>(i)].imag() * w;
                }
        }
    }
    auto set = std::make_shared<StemSet>();
    set->vocals = out[0];
    set->bass = out[1];
    set->drums = out[2];
    return set;
}

// ---------------------------------------------------------------------------------
// The instrument
//
// Each voice is a phase vocoder that builds its output from overlapping frames. A frame
// is read from the sample at `step` samples per output sample, which sets the pitch;
// how far the reading point moves between frames sets the speed. So the two never
// touch each other. When they agree (no stretch), frames are just added back together
// and the chop comes out sample for sample as it went in.
// ---------------------------------------------------------------------------------
namespace
{
constexpr auto kernelReach = 10, kernelDetail = 512;
constexpr auto maxStep = 4.0;           // two octaves up

const std::vector<float>& kernel()      // half of a windowed sinc
{
    static const auto table = []
    {
        std::vector<float> t(static_cast<size_t>(kernelReach * kernelDetail + 2), 0.0f);
        for (auto i = 0; i < kernelReach * kernelDetail; ++i)
        {
            const auto v = i / static_cast<double>(kernelDetail), a = v * juce::MathConstants<double>::pi;
            t[static_cast<size_t>(i)] = static_cast<float>((i == 0 ? 1.0 : std::sin(a) / a) * juce::square(std::cos(a / (2.0 * kernelReach))));
        }
        return t;
    }();
    return table;
}
}

struct Chopper::Voice
{
    bool playing = false, gate = false, reverse = false, held = false;
    int pad = 0, note = 0;
    juce::int64 from = 0, length = 0, age = 0;
    float velocity = 1.0f, noteShift = 0.0f;

    // Everything below is in output samples, except `centre`, which is in the sample.
    juce::int64 made = 0;               // frames so far
    double centre = 0.0;                // the middle of the last frame, from the chop's start
    double wanted = 0.0;                // where a perfect clock would have it
    double step = 1.0;                  // pitch of the last frame
    bool aligned = true;                // the last frame was untouched audio
    int ready = 0;                      // finished samples still to play
    double heard = 0.0, heardStep = 0.0;   // reading point of the next sample to play
    int played = 0;
    int fade = -1, fadeLength = 1;      // samples of fade-out left, -1 = none
    float lastGain = -1.0f, lastPan = 0.0f;
    std::vector<float> left, right;     // frames being added up
    std::vector<Complex> before;        // spectrum of the last frame, as played
};

struct Chopper::Workspace
{
    explicit Workspace(double rateIn) : rate(rateIn), fft(sizeFor(rateIn, 2048)), window(hann(fft.size)),
        a(static_cast<size_t>(fft.size)), b(static_cast<size_t>(fft.size)), turn(static_cast<size_t>(fft.size / 2 + 1)),
        loud(static_cast<size_t>(fft.size / 2 + 1)), l(static_cast<size_t>(fft.size)), r(static_cast<size_t>(fft.size)),
        rawLeft(static_cast<size_t>(fft.size * static_cast<int>(maxStep) + 4 * kernelReach * static_cast<int>(maxStep) + 16)), rawRight(rawLeft.size())
    {
        kernel();
    }

    double rate;
    Fft fft;
    std::vector<float> window;
    std::vector<Complex> a, b, turn;
    std::vector<float> loud, l, r, rawLeft, rawRight;
};

Chopper::Chopper(SourcePtr soundIn) : sound(std::move(soundIn)) {}
Chopper::~Chopper() = default;

void Chopper::setSettings(const ChopSettings& next)
{
    const juce::SpinLock::ScopedLockType hold(lock);
    settings = next;
}

void Chopper::setStems(StemSetPtr next)
{
    {
        const juce::SpinLock::ScopedLockType hold(lock);
        stems.swap(next);
    }
    // The old ones, if this was the last user, are freed here and not on the audio thread.
}

Chopper::Now Chopper::getNow() const noexcept { return { nowPad.load(), nowAt.load() }; }

std::unique_ptr<BuiltInInstrument> Chopper::fresh() const
{
    auto twin = std::make_unique<Chopper>(sound);
    const juce::SpinLock::ScopedLockType hold(lock);
    twin->settings = settings;
    twin->stems = stems;
    return twin;
}

void Chopper::prepare(double rate)
{
    auto nextWork = std::make_unique<Workspace>(rate);
    std::vector<Voice> nextVoices(8);
    for (auto& v : nextVoices)
    {
        v.left.resize(static_cast<size_t>(nextWork->fft.size));
        v.right.resize(static_cast<size_t>(nextWork->fft.size));
        v.before.resize(static_cast<size_t>(nextWork->fft.size));
    }
    const juce::SpinLock::ScopedLockType hold(lock);
    work.swap(nextWork);
    voices.swap(nextVoices);
}

void Chopper::silence()
{
    const juce::SpinLock::ScopedLockType hold(lock);
    for (auto& v : voices)
        v.playing = false;
    nowPad = -1;
}

void Chopper::noteOn(int pitch, float velocity)
{
    const juce::SpinLock::ScopedLockType hold(lock);
    if (work == nullptr || sound == nullptr || sound->audio == nullptr)
        return;
    const auto index = settings.keys ? settings.selected : pitch - ChopSettings::firstNote;
    if (index < 0 || index >= ChopSettings::padCount)
        return;
    const auto& pad = settings.pads[static_cast<size_t>(index)];
    const auto from = juce::jlimit<juce::int64>(0, sound->audio->getNumSamples(), pad.from);
    const auto to = juce::jlimit<juce::int64>(from, sound->audio->getNumSamples(), pad.to);
    if (!pad.used || to - from < 16)
        return;

    auto letGo = [this](Voice& v)       // 4 ms, so nothing clicks
    {
        if (v.playing && v.fade < 0)
            v.fade = v.fadeLength = static_cast<int>(work->rate * 0.004);
    };
    auto* voice = &voices[0];
    for (auto& v : voices)
    {
        if (!settings.poly || (v.note == pitch && v.playing))
            letGo(v);
        if (voice->playing && (!v.playing || (v.fade >= 0 && voice->fade < 0) || ((v.fade >= 0) == (voice->fade >= 0) && v.age < voice->age)))
            voice = &v;
    }
    auto& v = *voice;
    v.playing = v.held = true;
    v.gate = pad.gate;
    v.reverse = pad.reverse;
    v.pad = index;
    v.note = pitch;
    v.from = from;
    v.length = to - from;
    v.age = ++counter;
    v.velocity = velocity / 0.8f;       // 0.8 is the normal hit
    v.noteShift = settings.keys ? static_cast<float>(pitch - 60) : 0.0f;
    v.made = 0;
    v.centre = v.wanted = v.heard = 0.0;
    v.aligned = true;
    v.ready = v.played = 0;
    v.fade = -1;
    v.lastGain = -1.0f;
    std::fill(v.left.begin(), v.left.end(), 0.0f);
    std::fill(v.right.begin(), v.right.end(), 0.0f);
}

void Chopper::noteOff(int pitch)
{
    const juce::SpinLock::ScopedLockType hold(lock);
    for (auto& v : voices)
        if (v.playing && v.held && v.note == pitch)
        {
            v.held = false;
            if (v.gate && v.fade < 0)
                v.fade = v.fadeLength = static_cast<int>(work->rate * 0.012);
        }
}

// Reads `count` samples of the chop, starting `from` samples in, `step` apart. The stems
// are mixed here, so their buttons work while a chop is playing.
void Chopper::fetch(const Voice& v, double from, double step, float* left, float* right, int count)
{
    const auto& audio = *sound->audio;
    const auto stereo = audio.getNumChannels() > 1;
    const auto end = static_cast<juce::int64>(audio.getNumSamples());
    const auto whole = std::floor(from);
    const auto exact = juce::exactlyEqual(step, 1.0) && juce::exactlyEqual(whole, from);
    const auto stretch = juce::jmax(1.0, step);     // a wider, lower filter when pitching up
    const auto reach = exact ? 0 : static_cast<int>(std::ceil(kernelReach * stretch)) + 1;
    const auto first = static_cast<juce::int64>(whole) - reach;
    const auto needed = juce::jmin(static_cast<int>(work->rawLeft.size()), static_cast<int>(std::ceil((count - 1) * step)) + 2 * reach + 2);

    const auto& g = settings.stems;
    const auto split = stems != nullptr && stems->vocals->getNumSamples() == end
                       && !(juce::exactlyEqual(g[0], g[1]) && juce::exactlyEqual(g[1], g[2]) && juce::exactlyEqual(g[2], g[3]));
    for (auto c = 0; c < 2; ++c)
    {
        auto* raw = (c == 0 ? work->rawLeft : work->rawRight).data();
        const auto channel = stereo ? c : 0;
        const auto* in = audio.getReadPointer(channel);
        const float* parts[3] = {};
        if (split)
        {
            parts[0] = stems->vocals->getReadPointer(juce::jmin(channel, stems->vocals->getNumChannels() - 1));
            parts[1] = stems->bass->getReadPointer(juce::jmin(channel, stems->bass->getNumChannels() - 1));
            parts[2] = stems->drums->getReadPointer(juce::jmin(channel, stems->drums->getNumChannels() - 1));
        }
        for (auto i = 0; i < needed; ++i)
        {
            const auto p = first + i;
            const auto at = v.reverse ? v.from + v.length - 1 - p : v.from + p;
            if (p < 0 || at < 0 || at >= end)   // nothing from before the chop: the hit stays clean
                raw[i] = 0.0f;
            else if (split)                     // melody is what's left of the original
                raw[i] = g[1] * in[at] + (g[0] - g[1]) * parts[0][at] + (g[2] - g[1]) * parts[1][at] + (g[3] - g[1]) * parts[2][at];
            else
                raw[i] = g[0] * in[at];
        }
    }
    if (exact)
    {
        std::copy_n(work->rawLeft.data(), count, left);
        std::copy_n(work->rawRight.data(), count, right);
        return;
    }
    const auto& k = kernel();
    const auto scale = static_cast<float>(1.0 / stretch);
    for (auto i = 0; i < count; ++i)
    {
        const auto at = from - whole + reach + i * step;
        const auto lo = juce::jmax(0, static_cast<int>(std::ceil(at - kernelReach * stretch))), hi = juce::jmin(needed - 1, static_cast<int>(std::floor(at + kernelReach * stretch)));
        auto l = 0.0f, r = 0.0f;
        for (auto j = lo; j <= hi; ++j)
        {
            const auto x = static_cast<float>(std::abs(j - at)) * scale * kernelDetail;
            const auto n = static_cast<size_t>(x);
            const auto w = k[n] + (x - static_cast<float>(n)) * (k[n + 1] - k[n]);
            l += w * work->rawLeft[static_cast<size_t>(j)];
            r += w * work->rawRight[static_cast<size_t>(j)];
        }
        left[i] = l * scale;
        right[i] = r * scale;
    }
}

// Makes one more frame, which finishes another hop of output.
void Chopper::nextFrame(Voice& v)
{
    auto& w = *work;
    const auto size = w.fft.size, hop = size / 4, half = size / 2;
    const auto& pad = settings.pads[static_cast<size_t>(v.pad)];
    auto step = std::pow(2.0, (settings.semitones + pad.semitones + v.noteShift) / 12.0);
    auto speed = settings.speed * pad.speed;
    if (settings.vinyl)
        speed = step = step * speed;
    step = juce::jlimit(1.0 / maxStep, maxStep, step);
    speed = settings.vinyl ? step : juce::jlimit(1.0 / 8.0, 8.0, speed);

    // The first three frames lie mostly before the chop; they're the run-up.
    const auto middle = static_cast<double>((v.made - 3) * hop + half);   // in output samples
    const auto last = v.centre;
    auto natural = v.made == 0 || (middle <= half && v.aligned);
    if (v.made == 0)
        v.centre = v.wanted = middle * step;
    else
    {
        v.wanted += hop * speed;
        // The attack plays at its own speed, then the clock catches up over the next frames.
        const auto move = natural ? hop * step : juce::jmax(0.0, hop * speed + 0.25 * (v.wanted - (last + hop * speed)));
        const auto near = std::abs(move - hop * step) < 1.0e-6 && juce::exactlyEqual(step, v.step);
        v.centre = last + (near ? hop * step : move);
        if (juce::exactlyEqual(step, 1.0))   // no pitch change: read whole samples, which is quicker and exact
            v.centre = std::round(v.centre);
        natural = natural || (v.aligned && near);
    }

    fetch(v, v.centre - half * step, step, w.l.data(), w.r.data(), size);
    if (natural)
        v.aligned = true;
    else
    {
        auto spectrum = [&](std::vector<Complex>& into)
        {
            for (size_t i = 0; i < into.size(); ++i)
                into[i] = Complex(w.l[i], w.r[i]) * w.window[i];
            w.fft.forward(into.data());
        };
        spectrum(w.b);
        if (v.aligned)                   // coming off untouched audio: work out what it was
        {
            fetch(v, last - half * v.step, v.step, w.l.data(), w.r.data(), size);
            spectrum(v.before);
            v.aligned = false;
        }
        fetch(v, v.centre - (half + hop) * step, step, w.l.data(), w.r.data(), size);
        spectrum(w.a);                   // one hop earlier in the sample

        // Each peak carries on turning from where the last frame left it, and the bins
        // around it turn with it. Left and right share the turn, so the image holds still.
        auto pair = [size](const std::vector<Complex>& x, int k) { return std::pair{ x[static_cast<size_t>(k)], std::conj(x[static_cast<size_t>((size - k) % size)]) }; };
        for (auto k = 0; k <= half; ++k)
        {
            const auto [p, q] = pair(w.b, k);
            w.loud[static_cast<size_t>(k)] = power(p) + power(q);
        }
        auto turnOf = [&](int k)
        {
            const auto [y1, y2] = pair(v.before, k);
            const auto [a1, a2] = pair(w.a, k);
            if (w.loud[static_cast<size_t>(k)] > 6.0f * (power(a1) + power(a2)))
                return Complex(1.0f, 0.0f);          // a new hit: keep its own shape, so it stays sharp
            const auto t = times(y1, std::conj(a1)) + times(y2, std::conj(a2));
            const auto size2 = std::sqrt(power(t));
            return size2 > 1.0e-12f ? t / size2 : Complex(1.0f, 0.0f);
        };
        auto isPeak = [&](int k)
        {
            const auto v0 = w.loud[static_cast<size_t>(k)];
            for (auto j = juce::jmax(0, k - 2); j <= juce::jmin(half, k + 2); ++j)
                if (w.loud[static_cast<size_t>(j)] > v0)
                    return false;
            return true;
        };
        auto start = 0, peak = -1;
        for (auto k = 0; k <= half; ++k)
        {
            if (!isPeak(k))
                continue;
            if (peak >= 0)
            {
                auto border = peak;      // the quietest bin between two peaks divides them
                for (auto j = peak; j <= k; ++j)
                    if (w.loud[static_cast<size_t>(j)] < w.loud[static_cast<size_t>(border)])
                        border = j;
                std::fill(w.turn.begin() + start, w.turn.begin() + juce::jmax(start, border), turnOf(peak));
                start = juce::jmax(start, border);
            }
            peak = k;
        }
        std::fill(w.turn.begin() + start, w.turn.end(), peak >= 0 ? turnOf(peak) : Complex(1.0f, 0.0f));
        for (auto k = 0; k <= half; ++k)
        {
            const auto n = static_cast<size_t>(k), mirror = static_cast<size_t>((size - k) % size);
            const auto t = k == 0 || k == half ? Complex(1.0f, 0.0f) : w.turn[n];
            v.before[n] = times(w.b[n], t);
            if (mirror != n)
                v.before[mirror] = times(w.b[mirror], std::conj(t));
        }
        w.b = v.before;                  // same size, so nothing is allocated
        w.fft.inverse(w.b.data());
        for (size_t i = 0; i < w.b.size(); ++i)
        {
            w.l[i] = w.b[i].real();
            w.r[i] = w.b[i].imag();
        }
    }

    // Move the finished hop out of the way and add this frame.
    if (v.made > 0)
    {
        std::copy(v.left.begin() + hop, v.left.end(), v.left.begin());
        std::copy(v.right.begin() + hop, v.right.end(), v.right.begin());
        std::fill(v.left.end() - hop, v.left.end(), 0.0f);
        std::fill(v.right.end() - hop, v.right.end(), 0.0f);
    }
    for (size_t i = 0; i < static_cast<size_t>(size); ++i)
    {
        const auto gain = (v.aligned ? w.window[i] * w.window[i] : w.window[i]) / 1.5f;
        v.left[i] += w.l[i] * gain;
        v.right[i] += w.r[i] * gain;
    }
    v.step = step;
    ++v.made;
    if (v.made > 3)
    {
        v.ready = hop;
        v.heardStep = speed;
    }
}

void Chopper::render(float* left, float* right, int numSamples)
{
    const juce::SpinLock::ScopedLockType hold(lock);
    if (work == nullptr || sound == nullptr || sound->audio == nullptr)
        return;
    const auto hop = work->fft.size / 4;
    constexpr auto rampIn = 24;
    const Voice* newest = nullptr;

    for (auto& v : voices)
    {
        if (!v.playing)
            continue;
        const auto& pad = settings.pads[static_cast<size_t>(v.pad)];
        const auto gain = pad.gain * v.velocity;
        if (v.lastGain < 0.0f)
        {
            v.lastGain = gain;
            v.lastPan = pad.pan;
        }
        const auto gainStep = (gain - v.lastGain) / static_cast<float>(numSamples), panStep = (pad.pan - v.lastPan) / static_cast<float>(numSamples);

        for (auto i = 0; i < numSamples; ++i)
        {
            while (v.ready == 0)
                nextFrame(v);
            const auto at = static_cast<size_t>(hop - v.ready);
            // Fade out over the chop's last 2 ms, whatever speed it's running at.
            const auto remaining = (static_cast<double>(v.length) - v.heard) / juce::jmax(0.01, v.heardStep);
            if (remaining <= 0.0 || v.fade == 0)
            {
                v.playing = false;
                break;
            }
            auto level = v.lastGain * juce::jmin(1.0f, static_cast<float>(remaining / (work->rate * 0.002)));
            if (v.played < rampIn && v.from > 0)
                level *= static_cast<float>(v.played + 1) / rampIn;
            if (v.fade > 0)
                level *= static_cast<float>(v.fade--) / static_cast<float>(v.fadeLength);
            left[i] += level * v.left[at] * juce::jmin(1.0f, 1.0f - v.lastPan);
            if (right != left)
                right[i] += level * v.right[at] * juce::jmin(1.0f, 1.0f + v.lastPan);
            v.lastGain += gainStep;
            v.lastPan += panStep;
            v.heard += v.heardStep;
            ++v.played;
            --v.ready;
        }
        if (v.playing && v.fade < 0 && (newest == nullptr || v.age > newest->age))
            newest = &v;
    }
    if (newest != nullptr)
        nowAt = static_cast<double>(newest->reverse ? newest->from + newest->length - static_cast<juce::int64>(newest->heard) : newest->from + static_cast<juce::int64>(newest->heard)) / work->rate;
    nowPad = newest != nullptr ? newest->pad : -1;
}
}
