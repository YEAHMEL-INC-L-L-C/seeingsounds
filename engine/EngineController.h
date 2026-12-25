#pragma once

#include <JuceHeader.h>

#include "AudioEngine.h"
#include "Chopper.h"
#include "Plugins.h"

#include <atomic>
#include <map>

namespace seeing_sounds
{
// Native side of Seeing Sounds: the sound card, the audio engine, file loading and
// plug-in discovery, packaged for the web UI.
// Formats: LV2 + VST3 everywhere, plus Audio Units on macOS (see CMakeLists.txt).
class EngineController final : private juce::Timer
{
public:
    EngineController();
    ~EngineController() override;

    juce::var getStatus() const;

    // ---- sound card ----
    // Opens the output device (the last one used, else the system default). The app
    // calls this; terminal modes that don't need sound never do.
    juce::String startAudio();
    void stopAudio();
    juce::var getDeviceAsVar() const;
    void showAudioSettings();
    juce::AudioDeviceManager& getDeviceManager() noexcept { return devices; }

    AudioEngine& getEngine() noexcept { return engine; }

    // ---- songs ----
    // The page owns the arrangement (tracks, clips, patterns, notes) as one plain
    // object, "the song", and sends it here after every edit; docs/SONG.md lists the
    // fields. The engine owns the sounds and the plug-ins. `heard` = the edit changes
    // what you hear, so the loudness should be measured again.
    void setSong(const juce::var& song, bool heard);
    juce::var getStateAsVar() const;                // song + sounds + racks + transport + device
    juce::var getTransportAsVar() const;
    juce::var getMetersAsVar();
    juce::var getSourcesAsVar() const;
    juce::var getRacksAsVar() const;

    // Quick mixer moves that don't need the whole song: { db, pan, mute, solo, mon }.
    bool setTrack(int id, const juce::var& changes);
    void setMasterDb(float db);

    // Loads files in the background, then sends "imported" { purpose, sources } so the
    // page can place them. `purpose` is the page's own note about what they're for.
    void addFiles(const juce::Array<juce::File>& files, const juce::String& purpose, std::function<void(int added)> done = {});
    void importWithChooser(const juce::String& purpose);   // native "open files" dialog
    void exportWithChooser();                              // native "save as" dialog
    void exportTo(const juce::File& file, std::function<void(juce::String error)> done = {});
    void loadDemo();                                       // sends "imported" with purpose "demo"
    juce::var getBuiltInSound(const juce::String& id);     // any id from soundKit()

    // ---- the sound browser ----
    // The app's own kit, and the folders you've added: { kit: [{ id, name, group }],
    // folders: [{ path, name, missing }] }. Folders are remembered between sessions.
    juce::var getSoundLibrary() const;
    void addSoundFolderWithChooser();                      // sends "library" when it's added
    void addSoundFolder(const juce::File& folder);
    void removeSoundFolder(const juce::File& folder);      // only forgets it; the files stay
    // Every sound inside an added folder, as paths relative to it: { path, files, more }.
    // Looks in the background, since sample packs can be huge.
    void listSounds(const juce::File& folder, std::function<void(juce::var)> done);
    // Plays a kit id or a file once without adding it to the song. Empty = stop.
    void previewSound(const juce::String& idOrPath, std::function<void(juce::var)> done);

    // ---- the Chopper ----
    // Tempo, key and hits of a sound: { bpm, beat, bpmConfidence, key, keyConfidence, hits }.
    // Worked out once per sound, in the background.
    void chopInfo(int sourceId, std::function<void(juce::var)> done);
    // One-click chops: { count, round, keep: [seconds] } -> [seconds].
    juce::var chopPicks(int sourceId, const juce::var& options) const;
    // Splits a sound into stems: "quick" (no AI, always there) or "ai" (the local model,
    // if scripts/ss stems-install has been run). Progress and the result arrive as "stems"
    // events: { src, how, progress, state: "working" / "ready" / "failed", error }.
    void splitStems(int sourceId, const juce::String& how);
    void cancelStems(int sourceId);
    // Puts the stems in the song as new sounds, sent as "imported" with purpose "stems".
    void stemsToTracks(int sourceId, bool ai);
    juce::var getChopperStatus(int trackId) const;   // { pad, seconds } while it plays, and { ai } if the model's there
    static juce::File stemFolder();

    // ---- playing and recording ----
    void togglePlay();
    void pause();                                   // also ends a recording and keeps the take
    void playNote(int trackId, int pitch, float velocity);   // velocity 0 = let go
    // Records every armed audio track, plus notes played live, from `beat` after
    // `countInBars` of clicks. Says why in `done` if it can't.
    void record(double beat, int countInBars, std::function<void(juce::String error)> done);
    // Opens the microphone (asking macOS for permission the first time).
    void openInputs(std::function<void(juce::String error)> done);
    void setRecordingOffsetMs(double ms);

    // ---- project files ----
    void newProject();
    void openProject(const juce::File& file);       // sends "project" when it's loaded
    void openWithChooser();
    void save(bool askWhere);
    bool restoreSession(bool evenAfterCrash);       // the song from last time, if there is one
    void saveSession();                             // called on quit and now and then

    // Files dropped on the page arrive as bytes, in base64 chunks: begin, append..., finish.
    // They're saved under the app's data folder ("Imported") and loaded like any file.
    int beginUpload(const juce::String& fileName);
    bool appendUpload(int uploadId, const juce::String& base64);
    void finishUpload(int uploadId, const juce::String& purpose, std::function<void(int added)> done);

    // For the page's meters and analysers: output samples since `since` (from a previous
    // call; 0 the first time), as { total, count, data } with data = base64 float32,
    // left then right.
    juce::var readScope(juce::int64 since, int maxSamples);

    // The whole mix for the page (Infinity's timeline plays and exports it): mixBegin()
    // renders it and returns { frames, sampleRate, channels }, then mixChunk(start, count)
    // returns base64 16-bit samples, interleaved, for that range. The render is
    // released after the last chunk.
    void mixBegin(std::function<void(juce::var)> done);
    juce::var mixChunk(int start, int count);

    // Waveform overview of a sound: { id, block, channels, sampleRate, data } with data =
    // base64 float32 min/max pairs per `block` samples, channel by channel.
    juce::var getPeaks(int id, int block);

    // ---- events to the UI ----
    // type is "transport", "tracks", "log" or "device"; set by the window that shows the UI.
    std::function<void(const juce::String& type, const juce::var& payload)> onEvent;
    void log(const juce::String& level, const juce::String& message);

    // Measures loudness now. Songs with plug-ins only measure when asked, because it
    // has to play the whole song through them.
    void measure();

    // ---- plug-ins ----
    PluginLibrary& getLibrary() noexcept { return library; }
    juce::var getPluginsAsVar() const;
    // Track 0 is the master. Instruments replace the track's instrument; effects go last.
    void addPlugin(int trackId, const juce::String& identifier);
    void removePlugin(int trackId, int slotId);
    void movePlugin(int trackId, int slotId, int newIndex);
    void bypassPlugin(int trackId, int slotId, bool bypass);
    void openPlugin(int trackId, int slotId);

    // For the terminal report: opens every plug-in in this process. Blocking.
    juce::Array<juce::PluginDescription> listPluginsNow();

    // Creates the plug-in and runs it on silence for `seconds` of real time (paced like
    // a live audio callback), to prove it can be hosted. Sample-based instruments load
    // their sounds in the background, so give them time before tearing down.
    // Returns an empty string on success, otherwise why it failed.
    juce::String testLoad(const juce::PluginDescription& description, double sampleRate, int blockSize,
                          double seconds);

    static juce::String audioFileWildcard();
    static juce::File dataFolder();   // the app's own settings and imported files

private:
    using Mix = std::shared_ptr<const juce::AudioBuffer<float>>;

    void timerCallback() override;
    void scheduleAnalysis();
    void startAnalysis();
    void analyse(Mix mix);
    void withMix(const juce::String& why, std::function<void(Mix)> use);
    void emit(const juce::String& type, const juce::var& payload);
    void markEdited(bool heard);
    juce::File deviceStateFile() const;
    juce::StringArray soundFolders() const;
    void setSoundFolders(const juce::StringArray& folders);
    juce::File sessionFile() const { return dataFolder().getChildFile("Last session.seeingsounds"); }
    juce::File recoveryFile() const { return dataFolder().getChildFile("Recovered session.seeingsounds"); }
    void keepForRecovery();
    juce::File restoreMarker() const { return dataFolder().getChildFile("restoring"); }
    void saveDeviceState();
    void openMidiInputs();

    SourcePtr addSource(const TrackPtr& decoded, const juce::String& builtIn = {});
    juce::var describe(const Source& source) const;
    void compileFor(const TrackList& list);
    std::unique_ptr<BuiltInInstrument> makeBuiltIn(int sound, bool chopper) const;
    void updateChopper(const Track& track, const juce::var& item);
    void stemsReady(int sourceId, bool ai, StemSetPtr stems);
    void stemEvent(int sourceId, bool ai, const juce::String& state, double progress, const juce::String& error = {});
    void rateChanged();
    void stopRecording();

    static bool configure(juce::AudioPluginInstance& plugin, double rate, int blockSize);
    void createSlot(const juce::PluginDescription& description, const juce::var& saved, std::function<void(SlotPtr, juce::String)> done);
    void changeRack(int trackId, const std::function<void(Rack&)>& change);
    void restoreRack(int trackId, juce::var saved);
    juce::var rackAsVar(const Track& track, bool withState) const;
    void rackChanged();

    juce::var projectAsVar() const;
    juce::String writeProject(const juce::File& file) const;
    void clearEverything();
    bool loadProject(const juce::File& file, const juce::File& shownAs, bool session);

    juce::AudioPluginFormatManager formatManager;
    PluginLibrary library;

    // Declared before the engine so they outlive every audio callback.
    juce::TimeSliceThread diskThread{ "SS recorder" };
    AudioEngine engine;
    juce::AudioDeviceManager devices;
    juce::MidiDeviceListConnection midiListener;
    bool audioRunning = false;

    juce::var song;                                 // as the page last sent it
    juce::var waitingSong;                          // sent while a render was running
    bool waitingHeard = false;
    std::map<int, SourcePtr> sources;
    int nextSource = 1, nextSlot = 1;
    std::map<int, std::shared_ptr<const SampleInfo>> sampleInfo;
    std::map<std::pair<int, bool>, StemSetPtr> stemSets;                        // by sound, and whether AI made them
    std::map<std::pair<int, bool>, std::shared_ptr<std::atomic<bool>>> splitting;   // set to true to stop one
    std::map<int, juce::var> parkedRacks;           // plug-ins of deleted tracks, for undo
    std::map<int, juce::Array<juce::var>> missing;  // plug-ins this computer doesn't have: kept when saving
    std::map<int, std::unique_ptr<PluginWindow>> windows;
    int pluginsLoading = 0;

    juce::File project;                             // empty until it's saved somewhere
    bool unsaved = false;
    double lastEdit = 0.0, lastSessionSave = 0.0;

    double recordFromBeat = 0.0, recordOffsetMs = 0.0;
    juce::int64 recordFrom = 0;

    bool lastPlaying = false;
    juce::int64 lastPosition = -1;
    int pendingLoads = 0;

    // The last render, reused while nothing has changed (export, loudness and Infinity
    // all want the same audio).
    Mix cachedMix;
    int cachedEdit = -1;
    double cachedAt = 0.0;
    int edit = 0;                                   // goes up with every change you can hear
    std::vector<std::function<void(Mix)>> waitingForMix;
    bool rendering = false;

    // Analysis runs on its own thread a moment after the last edit; a newer edit
    // cancels an older run.
    double analysisDue = 0.0;
    std::atomic<int> analysisGeneration{ 0 };
    std::atomic<bool> closing{ false };
    juce::ThreadPool analyser{ juce::ThreadPoolOptions{}.withThreadName("SS analysis").withNumberOfThreads(1) };
    juce::ThreadPool renderer{ juce::ThreadPoolOptions{}.withThreadName("SS render").withNumberOfThreads(1) };

    struct Upload
    {
        juce::File file;
        std::unique_ptr<juce::FileOutputStream> stream;
    };
    std::map<int, Upload> uploads;
    Mix mixForPage;
    int nextUpload = 1;
    std::shared_ptr<std::atomic<int>> previewRequest = std::make_shared<std::atomic<int>>(0);   // only the newest one plays

    std::unique_ptr<juce::FileChooser> chooser;
    juce::ThreadPool splitter{ juce::ThreadPoolOptions{}.withThreadName("SS stem splitter").withNumberOfThreads(1) };
    juce::ThreadPool loaders{ juce::ThreadPoolOptions{}.withThreadName("SS file loader").withNumberOfThreads(2) };

    JUCE_DECLARE_WEAK_REFERENCEABLE(EngineController)
};
}
