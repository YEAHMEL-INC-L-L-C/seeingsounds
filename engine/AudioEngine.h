#pragma once

#include <JuceHeader.h>

#include "Instruments.h"

#include <atomic>
#include <bitset>
#include <functional>
#include <memory>
#include <vector>

namespace seeing_sounds
{
// A stretch of a Source on the timeline. Cutting, trimming and moving only change
// these numbers; the audio itself is never touched.
struct Clip
{
    SourcePtr source;
    juce::int64 start = 0;      // where it begins in the song
    juce::int64 offset = 0;     // where it begins inside the source
    juce::int64 length = 0;
    juce::int64 fadeIn = 0, fadeOut = 0;
    float gain = 1.0f;
};

struct NoteEvent
{
    juce::int64 at = 0;
    bool on = false;
    juce::uint8 pitch = 60, velocity = 100;
};

// What a track plays, worked out from the song whenever it's edited.
struct TrackContent
{
    std::vector<Clip> clips;
    std::vector<NoteEvent> song;       // in time order, note-offs before note-ons
    std::vector<NoteEvent> pattern;    // the pattern being edited, for Pattern mode
    juce::int64 end = 0;               // last sample that matters in the song
};

// One hosted plug-in.
struct PluginSlot
{
    int id = 0;
    juce::PluginDescription description;
    std::unique_ptr<juce::AudioPluginInstance> plugin;
    std::atomic<bool> bypass{ false };

    int channels() const { return juce::jmax(2, plugin->getTotalNumInputChannels(), plugin->getTotalNumOutputChannels()); }
};
using SlotPtr = std::shared_ptr<PluginSlot>;

// A track's sound chain: an instrument (a plug-in or a built-in), then effects.
struct Rack
{
    SlotPtr instrument;
    std::shared_ptr<BuiltInInstrument> builtIn;
    std::vector<SlotPtr> inserts;

    bool hasPlugins() const { return instrument != nullptr || !inserts.empty(); }
    int latency() const;                        // samples added by the plug-ins
    juce::AudioBuffer<float> work;              // scratch, sized for the widest plug-in
};
using RackPtr = std::shared_ptr<Rack>;

// Writes one track's input to a WAV while it records. The audio thread only fills a
// queue; a disk thread does the writing, so a take is on disk as you sing it.
struct Recorder
{
    std::unique_ptr<juce::AudioFormatWriter::ThreadedWriter> writer;
    juce::File file;
    int input = 0, channels = 1;                // input 0, 1, or 2 = both as stereo
    std::atomic<bool> dropped{ false };
    std::atomic<juce::int64> written{ 0 };

    // Live waveform for the page: one peak per 512 samples.
    static constexpr int peakBlock = 512, peakCount = 8192;
    juce::AbstractFifo peakFifo{ peakCount };
    std::vector<float> peaks = std::vector<float>(peakCount);
    float peak = 0.0f;
    int peakFill = 0;

    void push(const float* const* data, int numSamples);
};
using RecorderPtr = std::shared_ptr<Recorder>;

// One mixer track. `audio` is a single clip for the terminal tools and tests; songs
// made in the app use `content`. Mixer settings are atomics, so the UI can change
// them while audio plays.
struct Track
{
    using Audio = AudioPtr;

    int id = 0;
    juce::String name;
    juce::File file;        // where it came from (empty for generated audio)

    Audio original;         // as decoded, at originalRate
    double originalRate = 0.0;
    Audio audio;            // resampled to the engine rate (the same buffer if rates match)

    std::atomic<juce::int64> startSample{ 0 };  // where the clip begins on the timeline
    std::atomic<float> gainDb{ 0.0f };
    std::atomic<float> pan{ 0.0f };             // -1 left .. 0 centre .. +1 right
    std::atomic<bool> mute{ false };
    std::atomic<bool> solo{ false };

    std::atomic<bool> armed{ false };
    std::atomic<bool> monitor{ false };         // hear the input through this track
    std::atomic<int> input{ 0 };                // 0, 1, or 2 = inputs 1+2 as stereo

    std::atomic<float> peakLeft{ 0.0f }, peakRight{ 0.0f };  // since the last readMeters()
    std::atomic<float> peakInput{ 0.0f };

    bool chopper = false;                       // message thread: its built-in is a Chopper
    int builtInSound = -1;                      // message thread: -1 audio track, 0 Vice Keys, else a sampler's sound

    std::shared_ptr<const TrackContent> content;
    RackPtr rack;
    RecorderPtr recorder;

    // Audio thread only.
    std::bitset<128> sounding;                  // notes the song started and hasn't ended
    float lastLeft = -1.0f, lastRight = -1.0f;  // gain at the end of the last block
    std::shared_ptr<juce::AudioBuffer<float>> delay;  // lines tracks up when plug-ins add latency
    int delayWrite = 0;
    std::atomic<int> delaySamples{ 0 };

    juce::int64 endSample() const
    {
        const auto clipEnd = startSample.load() + (audio != nullptr ? audio->getNumSamples() : 0);
        return content != nullptr ? juce::jmax(clipEnd, content->end) : clipEnd;
    }
};

using TrackPtr = std::shared_ptr<Track>;
using TrackList = std::vector<TrackPtr>;

// Same rule as ui/engine.js: -48 dB and below is silence.
float gainFromDb(float db) noexcept;

// Band-limited rate conversion, as used for every file. Slow: not for the audio thread.
AudioPtr toRate(const AudioPtr& audio, double fromRate, double rate);

// The native mixer, sequencer and transport. It's an AudioIODeviceCallback, so an
// AudioDeviceManager can drive it, and tests can call the callback directly.
//
// Threads: change tracks and settings from the message thread. The audio thread holds
// `lock` for one callback; the message thread takes it only to swap something in, and
// frees whatever it replaced afterwards, so nothing is ever freed on the audio thread.
// Other threads that need the track list hold `editLock`, which audio never touches.
class AudioEngine final : public juce::AudioIODeviceCallback
{
public:
    AudioEngine();
    ~AudioEngine() override;

    // Set by the device when it starts; call it yourself when there's no device.
    void prepare(double sampleRate, int maxBlockSize);
    double getSampleRate() const noexcept { return sampleRate.load(); }
    int getBlockSize() const noexcept { return maxBlock; }

    // ---- tracks (message thread) ----
    // Decodes a file (WAV, AIFF, FLAC, Ogg, MP3) and resamples it to the engine rate.
    // Slow: call it off the message thread, then addTrack() on the message thread.
    static TrackPtr loadFile(const juce::File& file, double engineRate, juce::String& error);
    static TrackPtr makeTrack(juce::String name, juce::AudioBuffer<float> audio, double rate, double engineRate);

    int addTrack(TrackPtr track);              // returns the new id
    bool removeTrack(int id);
    void clearTracks();
    void setTracks(TrackList tracks);          // the whole list at once, ids as given
    TrackPtr findTrack(int id) const;          // id 0 is the master
    TrackList getTracks() const;

    void setContent(const TrackPtr& track, std::shared_ptr<const TrackContent> content);
    void setRack(const TrackPtr& track, RackPtr rack);   // prepares nothing: see prepareRack
    void prepareRack(Rack& rack) const;        // sizes buffers and readies the built-in
    bool hasPlugins() const;
    void updateLatency();                      // message thread, after plug-ins change
    int getLatencySamples() const noexcept { return maxLatency.load(); }

    // ---- transport ----
    void play();
    void pause();
    void stop();                               // pause and go back to the start
    void seekSamples(juce::int64 position);
    void seekSeconds(double seconds);
    bool isPlaying() const noexcept { return playing.load(); }
    juce::int64 getPositionSamples() const noexcept { return position.load(); }
    double getPositionSeconds() const;
    juce::int64 getLengthSamples() const;
    double getLengthSeconds() const;

    // Everything time-related the sequencer needs. patternLength 0 = Song mode.
    struct Timing
    {
        double bpm = 120.0;
        int beatsPerBar = 4;
        bool loop = false;
        juce::int64 loopStart = 0, loopEnd = 0;
        juce::int64 patternLength = 0;
        bool metronome = false;
    };
    void setTiming(const Timing& timing);
    Timing getTiming() const;

    // ---- playing live ----
    juce::MidiMessageCollector& getLiveMidi() noexcept { return liveMidi; }
    void setLiveTrack(int id) noexcept { liveTrack.store(id); }

    // Plays a sound once, over whatever is playing, to hear it before using it. A new one
    // replaces the last; null stops it. It goes to the speakers and meters only, never
    // into a render or export.
    void preview(AudioPtr sound);
    bool isPreviewing() const noexcept { return previewing.load(); }

    // ---- recording ----
    // Rolls from `from` after `countIn` samples of clicks, writing each track's recorder.
    void startRecording(juce::int64 from, juce::int64 countIn);
    void stopRecording();                      // also pauses; recorders are then safe to close
    bool isRecording() const noexcept { return recording.load(); }
    void setRecorder(const TrackPtr& track, RecorderPtr recorder);

    // Notes played live while recording, in song (or pattern) samples.
    struct LiveNote { juce::int64 at; bool on; juce::uint8 pitch, velocity; };
    std::vector<LiveNote> takeLiveNotes();

    void setMasterDb(float db) noexcept { masterDb.store(db); }
    float getMasterDb() const noexcept { return masterDb.load(); }
    TrackPtr getMaster() const { return masterTrack; }

    // Peaks since the last call, then reset. Index 0 is the master, then one per track.
    struct Meter { int id; float left, right, input; };
    std::vector<Meter> readMeters();

    // The last `numSamples` of the master output for a channel, oldest first (for scopes).
    void readSamples(int channel, float* destination, int numSamples) const;

    // For the page, which polls: how many samples have gone out since `since` (a count
    // from getScopeTotal()), copied newest last, at most maxSamples. Updates `since`.
    juce::int64 getScopeTotal() const noexcept { return scopeTotal.load(std::memory_order_acquire); }
    int readScopeSince(juce::int64& since, float* left, float* right, int maxSamples) const;

    float getLoad() const noexcept { return load.load(); }   // share of each buffer's time used, 0..1

    // ---- rendering ----
    // Renders a stretch of the song without a sound card. Not while a device is running.
    void render(juce::AudioBuffer<float>& out, juce::int64 start, int numSamples);

    // The whole song as the speakers would hear it, master gain included. Instruments
    // ring out at the end. Safe on any thread: it renders a copy of the engine.
    // A copy can't hold your plug-ins, so use renderLive() when hasPlugins().
    juce::AudioBuffer<float> renderMix() const;

    // The same through the real plug-ins. Call beginOffline() on the message thread
    // first, renderLive() on any thread, then endOffline() on the message thread;
    // the sound card plays silence in between.
    void beginOffline();
    juce::AudioBuffer<float> renderLive(const std::function<bool(double)>& progress);
    void endOffline();
    bool isOffline() const noexcept { return offline.load(); }

    // Waveform overview: per channel, min then max of every `block` samples.
    static std::vector<float> peaks(const juce::AudioBuffer<float>& audio, int block);

    // Writes audio to a WAV, replacing the file only once it's complete.
    static juce::String writeWav(const juce::AudioBuffer<float>& audio, double rate, const juce::File& file, int bitsPerSample);
    // renderMix() straight to a WAV. Returns an empty string on success.
    juce::String exportWav(const juce::File& file, int bitsPerSample = 24) const;

    // ---- AudioIODeviceCallback ----
    void audioDeviceIOCallbackWithContext(const float* const* inputChannelData, int numInputChannels,
                                          float* const* outputChannelData, int numOutputChannels, int numSamples,
                                          const juce::AudioIODeviceCallbackContext& context) override;
    void audioDeviceAboutToStart(juce::AudioIODevice* device) override;
    void audioDeviceStopped() override;

    // Called on the message thread after the device rate changed and tracks were resampled.
    std::function<void()> onTracksChanged;

private:
    // What plug-ins see when they ask for the tempo and position.
    struct PlayHead final : juce::AudioPlayHead
    {
        juce::Optional<PositionInfo> getPosition() const override { return info; }
        PositionInfo info;
    };

    struct Inputs { const float* const* data = nullptr; int count = 0; int offset = 0; };

    void setTrackList(TrackList newList);
    void resampleTracksForRate(double newRate);
    void pushScope(const juce::AudioBuffer<float>& block, int numSamples);
    void mixPreview(int numSamples);
    std::unique_ptr<AudioEngine> clone() const;
    juce::AudioBuffer<float> renderSong(const std::function<bool(double)>& progress);

    // One stretch with no jumps in time. Adds into mixBuffer from `outOffset`.
    void renderChunk(int outOffset, int numSamples, juce::int64 at, bool rolling, const Inputs& inputs);
    void readClips(const Track& track, juce::AudioBuffer<float>& out, juce::int64 at, int numSamples) const;
    void runPlugin(PluginSlot& slot, juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midi, int numSamples);
    void clickTrack(float* const* out, int numOut, int numSamples, juce::int64 at) const;
    void queueNotesOff() noexcept { notesOff = true; }
    juce::int64 lengthOf(const TrackList& list) const;

    std::atomic<double> sampleRate{ 48000.0 };
    int maxBlock = 512;
    std::atomic<bool> playing{ false };
    std::atomic<bool> recording{ false };
    std::atomic<bool> offline{ false };
    std::atomic<juce::int64> position{ 0 };
    juce::int64 soundFrom = 0;                 // guarded by lock: nothing but clicks before this
    bool notesOff = false;                     // guarded by lock
    Timing timing;                             // guarded by lock
    std::atomic<float> masterDb{ 0.0f };
    std::atomic<int> maxLatency{ 0 };
    std::atomic<float> load{ 0.0f };

    mutable juce::SpinLock lock;
    mutable juce::CriticalSection editLock;
    TrackList tracks;          // swapped under both locks; only the message thread edits it
    TrackPtr masterTrack;      // id 0: the master's effects and meters
    int nextId = 1;

    juce::AudioBuffer<float> mixBuffer, plainWork;
    juce::MidiBuffer midiBlock, liveBlock;
    juce::MidiMessageCollector liveMidi;
    std::atomic<int> liveTrack{ 0 };
    PlayHead playHead;

    // [0] is the sound being previewed, [1] the one before it, fading out so it can't click.
    struct PreviewVoice { AudioPtr sound; int at = 0; int fade = -1; };   // fade: samples left, -1 = none
    std::array<PreviewVoice, 2> previews;      // guarded by lock
    std::atomic<bool> previewing{ false };

    juce::AbstractFifo liveNoteFifo{ 4096 };
    std::vector<LiveNote> liveNotes = std::vector<LiveNote>(4096);

    static constexpr int scopeSize = 16384;
    std::unique_ptr<std::atomic<float>[]> scope;   // left then right, scopeSize each
    std::atomic<int> scopeWrite{ 0 };
    std::atomic<juce::int64> scopeTotal{ 0 };

    JUCE_DECLARE_WEAK_REFERENCEABLE(AudioEngine)
    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR(AudioEngine)
};
}
