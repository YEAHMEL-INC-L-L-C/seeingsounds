#include "Analysis.h"

#include <algorithm>
#include <cmath>
#include <limits>

// A line-for-line port of analysisWorker() in ui/engine.js, so the numbers match the
// browser version. JS's Math.round is floor(x + 0.5), used the same way here.
namespace seeing_sounds
{
namespace
{
constexpr double minusInfinity = -std::numeric_limits<double>::infinity();
constexpr double pi = juce::MathConstants<double>::pi;

double jsRound(double x) { return std::floor(x + 0.5); }

double powerToLufs(double p) { return p > 0.0 ? -0.691 + 10.0 * std::log10(p) : minusInfinity; }

// BS.1770 K-weighting: a high shelf, then a high pass, with the coefficients
// computed for any sample rate.
std::vector<double> kWeight(const float* x, int length, double fs)
{
    auto K = std::tan(pi * 1681.974450955533 / fs);
    auto Q = 0.7071752369554196;
    const auto Vh = std::pow(10.0, 3.999843853973347 / 20.0), Vb = std::pow(Vh, 0.4996667741545416);
    auto a0 = 1.0 + K / Q + K * K;
    const auto b0 = (Vh + Vb * K / Q + K * K) / a0, b1 = 2.0 * (K * K - Vh) / a0, b2 = (Vh - Vb * K / Q + K * K) / a0;
    const auto a1 = 2.0 * (K * K - 1.0) / a0, a2 = (1.0 - K / Q + K * K) / a0;
    K = std::tan(pi * 38.13547087602444 / fs);
    Q = 0.5003270373238773;
    a0 = 1.0 + K / Q + K * K;
    const auto c1 = 2.0 * (K * K - 1.0) / a0, c2 = (1.0 - K / Q + K * K) / a0;

    std::vector<double> y(static_cast<size_t>(length));
    double s1 = 0, s2 = 0, t1 = 0, t2 = 0;
    for (auto i = 0; i < length; ++i)
    {
        const double v = x[i], u = b0 * v + s1;
        s1 = b1 * v - a1 * u + s2;
        s2 = b2 * v - a2 * u;
        const auto w = u + t1;
        t1 = -2.0 * u - c1 * w + t2;
        t2 = u - c2 * w;
        y[static_cast<size_t>(i)] = w;
    }
    return y;
}

void loudness(const juce::AudioBuffer<float>& mix, double fs, MixAnalysis& result)
{
    const auto hop = static_cast<int>(jsRound(fs / 10.0));
    const auto n = mix.getNumSamples() / hop;
    std::vector<double> energy(static_cast<size_t>(n), 0.0);

    for (auto c = 0; c < mix.getNumChannels(); ++c)
    {
        const auto k = kWeight(mix.getReadPointer(c), mix.getNumSamples(), fs);
        for (auto h = 0; h < n; ++h)
        {
            double sum = 0.0;
            for (auto i = h * hop, end = i + hop; i < end; ++i)
                sum += k[static_cast<size_t>(i)] * k[static_cast<size_t>(i)];
            energy[static_cast<size_t>(h)] += sum / hop;
        }
    }

    auto slide = [&](int width)
    {
        std::vector<float> out(static_cast<size_t>(n), -std::numeric_limits<float>::infinity());
        double sum = 0.0;
        for (auto i = 0; i < n; ++i)
        {
            sum += energy[static_cast<size_t>(i)];
            if (i >= width)
                sum -= energy[static_cast<size_t>(i - width)];
            if (i >= width - 1)
                out[static_cast<size_t>(i)] = static_cast<float>(powerToLufs(std::max(0.0, sum / width)));
        }
        return out;
    };
    result.momentary = slide(4);
    result.shortTerm = slide(30);

    auto power = [](double lufs) { return std::pow(10.0, (lufs + 0.691) / 10.0); };
    auto meanPower = [&](const std::vector<double>& values)
    {
        double sum = 0.0;
        for (auto v : values)
            sum += power(v);
        return values.empty() ? std::numeric_limits<double>::quiet_NaN() : sum / static_cast<double>(values.size());
    };
    auto above = [](const std::vector<float>& values, double threshold)
    {
        std::vector<double> kept;
        for (auto v : values)
            if (v > threshold)
                kept.push_back(v);
        return kept;
    };
    auto above2 = [](const std::vector<double>& values, double threshold)
    {
        std::vector<double> kept;
        for (auto v : values)
            if (v > threshold)
                kept.push_back(v);
        return kept;
    };

    // Integrated: absolute gate at -70 LUFS, then a relative gate 10 LU down.
    result.integrated = minusInfinity;
    auto gated = above(result.momentary, -70.0);
    if (!gated.empty())
    {
        const auto relative = powerToLufs(meanPower(gated)) - 10.0;
        gated = above2(gated, relative);
        result.integrated = powerToLufs(meanPower(gated));
    }

    // Range: short-term values over -70 LUFS and within 20 LU of their mean, 10th to 95th percentile.
    result.range = std::numeric_limits<double>::quiet_NaN();
    auto terms = above(result.shortTerm, -70.0);
    if (terms.size() > 1)
    {
        const auto relative = powerToLufs(meanPower(terms)) - 20.0;
        terms = above2(terms, relative);
        std::sort(terms.begin(), terms.end());
        if (!terms.empty())
        {
            const auto last = static_cast<double>(terms.size() - 1);
            result.range = terms[static_cast<size_t>(jsRound(last * 0.95))] - terms[static_cast<size_t>(jsRound(last * 0.1))];
        }
    }
}

// 4x oversampling, 24-tap windowed sinc per phase.
double truePeak(const juce::AudioBuffer<float>& mix)
{
    constexpr int T = 24;
    double phases[3][T];
    for (auto p = 1; p <= 3; ++p)
    {
        double sum = 0.0;
        for (auto k = 0; k < T; ++k)
        {
            const auto d = k - (T / 2.0 - 1.0) - p / 4.0;
            const auto w = 0.5 + 0.5 * std::cos(pi * d / (T / 2.0 + 0.5));
            phases[p - 1][k] = std::sin(pi * d) / (pi * d) * w;
            sum += phases[p - 1][k];
        }
        for (auto& v : phases[p - 1])
            v /= sum;
    }

    double peak = 0.0;
    const auto length = mix.getNumSamples();
    std::vector<float> z(static_cast<size_t>(length + T * 2));

    for (auto c = 0; c < mix.getNumChannels(); ++c)
    {
        const auto* x = mix.getReadPointer(c);
        for (auto i = 0; i < length; ++i)
            peak = std::max(peak, static_cast<double>(std::abs(x[i])));

        std::fill(z.begin(), z.end(), 0.0f);
        std::copy_n(x, length, z.begin() + T);
        for (const auto& h : phases)
            for (auto i = 0; i < length + T; ++i)
            {
                double s = 0.0;
                for (auto k = 0; k < T; ++k)
                    s += h[k] * z[static_cast<size_t>(i + k)];
                peak = std::max(peak, std::abs(s));
            }
    }
    // Silence has no peak: -inf, which the page shows as a dash (the JS version said -240 dBTP).
    return peak > 0.0 ? 20.0 * std::log10(peak) : minusInfinity;
}

void fft(std::vector<double>& re, std::vector<double>& im)
{
    const auto n = static_cast<int>(re.size());
    for (int i = 1, j = 0; i < n; ++i)
    {
        auto b = n >> 1;
        for (; j & b; b >>= 1)
            j ^= b;
        j ^= b;
        if (i < j)
        {
            std::swap(re[static_cast<size_t>(i)], re[static_cast<size_t>(j)]);
            std::swap(im[static_cast<size_t>(i)], im[static_cast<size_t>(j)]);
        }
    }
    for (auto len = 2; len <= n; len <<= 1)
    {
        const auto a = -2.0 * pi / len;
        const auto half = len >> 1;
        for (auto k = 0; k < half; ++k)
        {
            const auto c = std::cos(a * k), s = std::sin(a * k);
            for (auto i = k; i < n; i += len)
            {
                const auto j = static_cast<size_t>(i + half), ii = static_cast<size_t>(i);
                const auto x = re[j] * c - im[j] * s, y = re[j] * s + im[j] * c;
                re[j] = re[ii] - x;
                im[j] = im[ii] - y;
                re[ii] += x;
                im[ii] += y;
            }
        }
    }
}

void spectrogram(const juce::AudioBuffer<float>& mix, double fs, MixAnalysis& result)
{
    constexpr int N = 4096, W = 1200, H = 160;
    result.spectrogramWidth = W;
    result.spectrogramHeight = H;
    result.spectrogram.assign(static_cast<size_t>(W * H), 0);

    const auto length = mix.getNumSamples();
    const auto* left = mix.getReadPointer(0);
    const auto* right = mix.getReadPointer(mix.getNumChannels() > 1 ? 1 : 0);

    std::vector<double> window(N);
    for (auto i = 0; i < N; ++i)
        window[static_cast<size_t>(i)] = 0.5 - 0.5 * std::cos(2.0 * pi * i / N);
    auto edge = [fs](int r) { return 20.0 * std::pow(1000.0, static_cast<double>(r) / H) * N / fs; };

    std::vector<double> re(N), im(N);
    for (auto c = 0; c < W; ++c)
    {
        std::fill(re.begin(), re.end(), 0.0);
        std::fill(im.begin(), im.end(), 0.0);
        const auto start = static_cast<int>(jsRound((c + 0.5) / W * length - N / 2.0));
        for (auto i = 0; i < N; ++i)
        {
            const auto p = start + i;
            if (p >= 0 && p < length)
                re[static_cast<size_t>(i)] = (static_cast<double>(left[p]) + right[p]) * 0.5 * window[static_cast<size_t>(i)];
        }
        fft(re, im);

        for (auto r = 0; r < H; ++r)
        {
            const auto a = edge(r), b = edge(r + 1);
            double m = 0.0;
            const auto first = std::max(1, static_cast<int>(std::floor(a)));
            const auto last = std::max(static_cast<int>(std::floor(b)), static_cast<int>(std::floor(a)));
            for (auto k = first; k <= last && k < N / 2; ++k)
            {
                const auto kk = static_cast<size_t>(k);
                m = std::max(m, re[kk] * re[kk] + im[kk] * im[kk]);
            }
            const auto d = 10.0 * std::log10(m * 16.0 / (static_cast<double>(N) * N) + 1e-20);   // full-scale sine = 0 dB
            const auto v = std::clamp((d + 96.0) / 90.0 * 255.0, 0.0, 255.0);
            result.spectrogram[static_cast<size_t>((H - 1 - r) * W + c)] = static_cast<std::uint8_t>(v);
        }
    }
}
}

MixAnalysis analyseMix(const juce::AudioBuffer<float>& mix, double sampleRate, const std::function<bool()>& shouldStop)
{
    const auto started = juce::Time::getMillisecondCounterHiRes();
    MixAnalysis result;
    auto stop = [&] { return shouldStop && shouldStop() ? (result.cancelled = true) : false; };

    loudness(mix, sampleRate, result);
    if (stop())
        return result;
    result.truePeak = truePeak(mix);
    if (stop())
        return result;
    spectrogram(mix, sampleRate, result);

    result.milliseconds = juce::Time::getMillisecondCounterHiRes() - started;
    return result;
}
}
