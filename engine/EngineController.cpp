#include "EngineController.h"
#include "Analysis.h"
#include "Demo.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <iostream>
#include <set>
#include <utility>

namespace seeing_sounds
{
namespace
{
juce::var object(std::initializer_list<std::pair<const char*, juce::var>> fields)
{
    auto* o = new juce::DynamicObject();
    for (const auto& [name, value] : fields)
        o->setProperty(name, value);
    return juce::var(o);
}

double number(const juce::var& from, const char* name, double otherwise = 0.0)
{
    const auto value = from[name];
    const auto d = value.isVoid() || value.isUndefined() ? otherwise : static_cast<double>(value);
    return std::isfinite(d) ? d : otherwise;
}

int whole(const juce::var& from, const char* name, int otherwise = 0)
{
    return juce::roundToInt(number(from, name, otherwise));
}

bool flag(const juce::var& from, const char* name) { return static_cast<bool>(from[name]); }

const juce::Array<juce::var>& items(const juce::var& from, const char* name)
{
    static const juce::Array<juce::var> none;
    const auto* list = from[name].getArray();
    return list != nullptr ? *list : none;
}

// Some instruments don't say they are one. No audio in, audio out: it's an instrument.
bool playsNotes(const juce::PluginDescription& d)
{
    return d.isInstrument || (d.numInputChannels == 0 && d.numOutputChannels > 0);
}

juce::File recordingsFolder()
{
    return juce::File::getSpecialLocation(juce::File::userMusicDirectory).getChildFile("Seeing Sounds").getChildFile("Recordings");
}
}

EngineController::EngineController()
    : library(formatManager, dataFolder().getChildFile("plugins.xml"))
{
    juce::addDefaultFormatsToManager(formatManager);
    library.refresh();

    juce::WeakReference<EngineController> self(this);
    engine.onTracksChanged = [self]
    {
        if (auto* controller = self.get())
            controller->rateChanged();
    };
    library.onProgress = [self](const juce::String& name, int done, int total)
    {
        if (auto* controller = self.get())
            controller->emit("scan", object({ { "name", name }, { "done", done }, { "total", total } }));
    };
    library.onScanned = [self]
    {
        if (auto* controller = self.get())
        {
            controller->log("info", "Found " + juce::String(controller->library.getAll().size()) + " plug-ins");
            for (const auto& file : controller->library.getSkipped())
                controller->log("warn", "Skipped " + juce::File(file).getFileName() + ": it crashed or hung while opening");
        }
    };
    library.onChanged = [self]
    {
        if (auto* controller = self.get())
            controller->emit("plugins", controller->getPluginsAsVar());
    };
}

EngineController::~EngineController()
{
    stopTimer();
    closing = true;
    ++analysisGeneration;
    for (const auto& [which, stop] : splitting)
        if (stop != nullptr)
            *stop = true;
    splitter.removeAllJobs(true, 30000);
    analyser.removeAllJobs(true, 30000);
    renderer.removeAllJobs(true, 30000);
    loaders.removeAllJobs(true, 30000);
    stopAudio();
    windows.clear();
    restoreMarker().deleteFile();   // we got here, so nothing crashed
}

juce::var EngineController::getStatus() const
{
    juce::StringArray formats;
    for (auto* format : formatManager.getFormats())
        formats.add(format->getName());

    auto* status = new juce::DynamicObject();
    status->setProperty("application", "Seeing Sounds");
    status->setProperty("version", "0.1.0");
    status->setProperty("platform", juce::SystemStats::getOperatingSystemName());
    status->setProperty("bridge", "JUCE WebBrowserComponent native integration enabled");
    status->setProperty("pluginFormats", formats.joinIntoString(", "));
    status->setProperty("audioBackend", audioRunning ? "native engine" : "native engine not started");
    status->setProperty("device", getDeviceAsVar());
    return juce::var(status);
}

// Where the app keeps its own files: ~/.config/Seeing Sounds on Linux,
// ~/Library/Application Support/Seeing Sounds on macOS (JUCE's "app data" folder on
// a Mac is ~/Library itself), %APPDATA%\Seeing Sounds on Windows.
juce::File EngineController::dataFolder()
{
    auto base = juce::File::getSpecialLocation(juce::File::userApplicationDataDirectory);
   #if JUCE_MAC
    base = base.getChildFile("Application Support");
   #endif
    return base.getChildFile("Seeing Sounds");
}

// ---------------------------------------------------------------------------------
// Sound card
// ---------------------------------------------------------------------------------
juce::File EngineController::deviceStateFile() const
{
    return dataFolder().getChildFile("audio-device.xml");
}

void EngineController::saveDeviceState()
{
    if (auto state = devices.createStateXml())
    {
        deviceStateFile().getParentDirectory().createDirectory();
        state->writeTo(deviceStateFile());
    }
}

juce::String EngineController::startAudio()
{
    if (audioRunning)
        return {};

    const auto saved = juce::XmlDocument::parse(deviceStateFile());

    // First run on Linux: if a JACK server is up (PipeWire's, via pw-jack, or jackd),
    // use it. It gives the small, steady buffers beats need. Audio settings can change it.
    if (saved == nullptr)
        for (auto* type : devices.getAvailableDeviceTypes())
            if (type->getTypeName() == "JACK")
            {
                type->scanForDevices();
                if (!type->getDeviceNames(false).isEmpty())
                    devices.setCurrentAudioDeviceType("JACK", false);
            }

    // Outputs only. The microphone opens the first time you arm a track (openInputs).
    const auto error = devices.initialise(0, 2, saved.get(), true);
    devices.addAudioCallback(&engine);
    audioRunning = true;
    startTimerHz(30);
    diskThread.startThread();

    devices.addMidiInputDeviceCallback({}, &engine.getLiveMidi());
    openMidiInputs();
    juce::WeakReference<EngineController> self(this);
    midiListener = juce::MidiDeviceListConnection::make([self]
    {
        if (auto* controller = self.get())
            controller->openMidiInputs();
    });

    if (error.isNotEmpty())
        log("error", "Sound card: " + error);
    else if (auto* device = devices.getCurrentAudioDevice())
        log("info", "Sound card: " + device->getTypeName() + " / " + device->getName() + ", "
                        + juce::String(device->getCurrentSampleRate(), 0) + " Hz, "
                        + juce::String(device->getCurrentBufferSizeSamples()) + " frames");
    else
        log("warn", "No sound card opened. Choose one in Options > Audio settings.");

    return error;
}

// Every keyboard that's plugged in just works, including ones plugged in later.
void EngineController::openMidiInputs()
{
    for (const auto& input : juce::MidiInput::getAvailableDevices())
        if (!devices.isMidiInputDeviceEnabled(input.identifier))
        {
            devices.setMidiInputDeviceEnabled(input.identifier, true);
            if (devices.isMidiInputDeviceEnabled(input.identifier))
                log("info", "MIDI keyboard: " + input.name);
        }
}

void EngineController::stopAudio()
{
    if (!audioRunning)
        return;
    if (engine.isRecording())
        stopRecording();
    saveDeviceState();
    midiListener = {};
    devices.removeMidiInputDeviceCallback({}, &engine.getLiveMidi());
    devices.removeAudioCallback(&engine);
    devices.closeAudioDevice();
    diskThread.stopThread(5000);
    audioRunning = false;
}

juce::var EngineController::getDeviceAsVar() const
{
    auto* device = devices.getCurrentAudioDevice();
    auto info = object({ { "open", device != nullptr } });
    if (device != nullptr)
    {
        const auto rate = device->getCurrentSampleRate();
        const auto buffer = device->getCurrentBufferSizeSamples();
        const auto setup = devices.getAudioDeviceSetup();
        auto* o = info.getDynamicObject();
        o->setProperty("type", device->getTypeName());
        o->setProperty("name", device->getName());
        o->setProperty("sampleRate", rate);
        o->setProperty("bufferSize", buffer);
        o->setProperty("outputLatencyMs", rate > 0 ? 1000.0 * (buffer + device->getOutputLatencyInSamples()) / rate : 0.0);
        o->setProperty("input", setup.inputDeviceName);
        o->setProperty("inputs", device->getActiveInputChannels().countNumberOfSetBits());
    }
    return info;
}

void EngineController::showAudioSettings()
{
    auto* selector = new juce::AudioDeviceSelectorComponent(devices, 0, 8, 2, 2, true, false, true, false);
    selector->setSize(520, 460);

    juce::DialogWindow::LaunchOptions options;
    options.content.setOwned(selector);
    options.dialogTitle = "Audio settings";
    options.dialogBackgroundColour = juce::Colour(0xff11141b);
    options.useNativeTitleBar = true;
    options.resizable = false;

    juce::WeakReference<EngineController> self(this);
    if (auto* window = options.launchAsync())
        window->enterModalState(true, juce::ModalCallbackFunction::create([self](int)
        {
            if (auto* controller = self.get())
            {
                controller->saveDeviceState();
                controller->emit("device", controller->getDeviceAsVar());
            }
        }), false);
}

void EngineController::openInputs(std::function<void(juce::String)> done)
{
    if (auto* device = devices.getCurrentAudioDevice(); device != nullptr && device->getActiveInputChannels().countNumberOfSetBits() > 0)
    {
        done({});
        return;
    }

    juce::WeakReference<EngineController> self(this);
    juce::RuntimePermissions::request(juce::RuntimePermissions::recordAudio, [self, done](bool granted)
    {
        juce::MessageManager::callAsync([self, done, granted]
        {
            auto* controller = self.get();
            if (controller == nullptr)
                return;
            if (!granted)
            {
                done("macOS is blocking the microphone. Turn on Seeing Sounds in System Preferences > Security & Privacy > Microphone, then reopen the app.");
                return;
            }

            auto& manager = controller->devices;
            auto* type = manager.getCurrentDeviceTypeObject();
            const auto names = type != nullptr ? type->getDeviceNames(true) : juce::StringArray();
            if (names.isEmpty())
            {
                done("No microphone or audio interface found. Plug yours in and try again.");
                return;
            }

            // Keep last time's input; otherwise an interface beats the laptop's own mic.
            auto setup = manager.getAudioDeviceSetup();
            if (!names.contains(setup.inputDeviceName))
            {
                setup.inputDeviceName = names.contains(setup.outputDeviceName) ? setup.outputDeviceName : juce::String();
                for (const auto* maker : { "Scarlett", "Focusrite" })
                    for (const auto& name : names)
                        if (name.containsIgnoreCase(maker))
                            setup.inputDeviceName = name;
                if (setup.inputDeviceName.isEmpty())
                    setup.inputDeviceName = names[type->getDefaultDeviceIndex(true)];
            }
            setup.useDefaultInputChannels = false;
            setup.inputChannels.clear();
            setup.inputChannels.setRange(0, 2, true);

            const auto error = manager.setAudioDeviceSetup(setup, true);
            controller->saveDeviceState();
            controller->emit("device", controller->getDeviceAsVar());
            auto* device = manager.getCurrentAudioDevice();
            if (error.isNotEmpty())
                done("Couldn't open " + setup.inputDeviceName + ": " + error);
            else if (device == nullptr || device->getActiveInputChannels().countNumberOfSetBits() == 0)
                done(setup.inputDeviceName + " opened without any inputs. Check Options > Audio settings.");
            else
            {
                controller->log("info", "Recording from " + setup.inputDeviceName);
                done({});
            }
        });
    });
}

void EngineController::setRecordingOffsetMs(double ms) { recordOffsetMs = juce::jlimit(-200.0, 200.0, ms); }

// ---------------------------------------------------------------------------------
// Sounds
// ---------------------------------------------------------------------------------
juce::String EngineController::audioFileWildcard()
{
    return "*.wav;*.wave;*.aif;*.aiff;*.aifc;*.flac;*.ogg;*.mp3";
}

SourcePtr EngineController::addSource(const TrackPtr& decoded, const juce::String& builtIn)
{
    auto source = std::make_shared<Source>();
    source->id = nextSource++;
    source->name = decoded->name;
    source->file = decoded->file;
    source->builtIn = builtIn;
    source->original = decoded->original;
    source->originalRate = decoded->originalRate;
    // Already converted while loading, unless the sound card changed speed meanwhile.
    const auto rate = engine.getSampleRate();
    const auto length = static_cast<int>(std::ceil(decoded->original->getNumSamples() / (decoded->originalRate / rate)));
    source->audio = decoded->audio->getNumSamples() == length ? decoded->audio : toRate(decoded->original, decoded->originalRate, rate);
    sources[source->id] = source;
    return source;
}

juce::var EngineController::describe(const Source& source) const
{
    return object({ { "id", source.id },
                    { "name", source.name },
                    { "file", source.file.getFullPathName() },
                    { "builtIn", source.builtIn },
                    { "channels", source.audio->getNumChannels() },
                    { "duration", source.audio->getNumSamples() / engine.getSampleRate() } });
}

juce::var EngineController::getSourcesAsVar() const
{
    juce::Array<juce::var> list;
    for (const auto& [id, source] : sources)
        list.add(describe(*source));
    return list;
}

juce::var EngineController::getBuiltInSound(const juce::String& id)
{
    const auto& kit = soundKit();
    const auto sound = std::find_if(kit.begin(), kit.end(), [&id](const KitSound& s) { return id == s.id; });
    if (sound == kit.end())
        return {};
    for (const auto& [number, source] : sources)
        if (source->builtIn == id)
            return describe(*source);
    const auto rate = engine.getSampleRate();
    return describe(*addSource(AudioEngine::makeTrack(sound->name, makeDrum(id, rate), rate, rate), id));
}

// ---------------------------------------------------------------------------------
// The sound browser
// ---------------------------------------------------------------------------------
juce::StringArray EngineController::soundFolders() const
{
    juce::StringArray folders;
    const auto saved = juce::JSON::parse(dataFolder().getChildFile("sound-folders.json"));
    if (const auto* list = saved.getArray())
        for (const auto& path : *list)
            if (juce::File::isAbsolutePath(path.toString()))
                folders.addIfNotAlreadyThere(path.toString());
    return folders;
}

void EngineController::setSoundFolders(const juce::StringArray& folders)
{
    juce::Array<juce::var> list;
    for (const auto& path : folders)
        list.add(path);
    const auto file = dataFolder().getChildFile("sound-folders.json");
    file.getParentDirectory().createDirectory();
    if (!file.replaceWithText(juce::JSON::toString(juce::var(list))))
        log("error", "Couldn't save your sound folders in " + file.getFullPathName());
    emit("library", getSoundLibrary());
}

juce::var EngineController::getSoundLibrary() const
{
    juce::Array<juce::var> kit, folders;
    for (const auto& sound : soundKit())
        kit.add(object({ { "id", sound.id }, { "name", sound.name }, { "group", sound.group } }));
    for (const auto& path : soundFolders())
    {
        const juce::File folder(path);
        folders.add(object({ { "path", path }, { "name", folder.getFileName() }, { "missing", !folder.isDirectory() } }));
    }
    return object({ { "kit", kit }, { "folders", folders } });
}

void EngineController::addSoundFolder(const juce::File& folder)
{
    if (!folder.isDirectory())
        return;
    auto folders = soundFolders();
    folders.addIfNotAlreadyThere(folder.getFullPathName());
    setSoundFolders(folders);
}

void EngineController::removeSoundFolder(const juce::File& folder)
{
    auto folders = soundFolders();
    folders.removeString(folder.getFullPathName());
    setSoundFolders(folders);
}

void EngineController::addSoundFolderWithChooser()
{
    chooser = std::make_unique<juce::FileChooser>("Choose a folder of sounds", juce::File::getSpecialLocation(juce::File::userMusicDirectory));
    juce::WeakReference<EngineController> self(this);
    chooser->launchAsync(juce::FileBrowserComponent::openMode | juce::FileBrowserComponent::canSelectDirectories,
                         [self](const juce::FileChooser& fc)
                         {
                             if (auto* controller = self.get(); controller != nullptr && fc.getResult() != juce::File())
                                 controller->addSoundFolder(fc.getResult());
                         });
}

void EngineController::listSounds(const juce::File& folder, std::function<void(juce::var)> done)
{
    if (!soundFolders().contains(folder.getFullPathName()))
    {
        done({});
        return;
    }

    juce::WeakReference<EngineController> self(this);
    loaders.addJob([self, folder, done, stop = &closing]
    {
        constexpr auto most = 30000;
        juce::StringArray files;
        auto more = false;
        for (const auto& entry : juce::RangedDirectoryIterator(folder, true, audioFileWildcard(),
                                                               juce::File::findFiles | juce::File::ignoreHiddenFiles,
                                                               juce::File::FollowSymlinks::noCycles))
        {
            if (stop->load())
                return;
            if (entry.getFile().getFileName().startsWith("._"))   // macOS leftovers on USB drives
                continue;
            if (files.size() >= most)
            {
                more = true;
                break;
            }
            files.add(entry.getFile().getRelativePathFrom(folder).replaceCharacter('\\', '/'));
        }
        files.sortNatural();

        juce::MessageManager::callAsync([self, folder, files, more, done]
        {
            if (self.get() == nullptr)
                return;
            juce::Array<juce::var> list;
            list.ensureStorageAllocated(files.size());
            for (const auto& file : files)
                list.add(file);
            done(object({ { "path", folder.getFullPathName() }, { "files", list }, { "more", more } }));
        });
    });
}

void EngineController::previewSound(const juce::String& idOrPath, std::function<void(juce::var)> done)
{
    const auto request = ++*previewRequest;
    if (idOrPath.isEmpty())
    {
        engine.preview(nullptr);
        done(object({ { "seconds", 0.0 } }));
        return;
    }

    const auto rate = engine.getSampleRate();
    juce::WeakReference<EngineController> self(this);
    loaders.addJob([self, idOrPath, rate, request, latest = previewRequest, done]
    {
        if (latest->load() != request)   // you've already clicked something else
        {
            juce::MessageManager::callAsync([done] { done({}); });
            return;
        }

        juce::String error;
        AudioPtr audio;
        if (juce::File::isAbsolutePath(idOrPath))
        {
            if (const auto track = AudioEngine::loadFile(juce::File(idOrPath), rate, error); track != nullptr)
                audio = track->audio;
        }
        else if (auto drum = makeDrum(idOrPath, rate); drum.getNumSamples() > 0)
            audio = std::make_shared<juce::AudioBuffer<float>>(std::move(drum));

        // The left channel's outline, about 160 columns, for the browser to draw.
        std::vector<float> shape;
        if (audio != nullptr)
        {
            shape = AudioEngine::peaks(*audio, juce::jmax(1, audio->getNumSamples() / 160));
            shape.resize(shape.size() / static_cast<size_t>(audio->getNumChannels()));
        }

        juce::MessageManager::callAsync([self, audio, shape, rate, request, latest, error, done]
        {
            auto* controller = self.get();
            if (controller == nullptr)
                return;
            if (latest->load() != request)
            {
                done({});
                return;
            }
            if (audio == nullptr)
            {
                done(object({ { "error", error.isNotEmpty() ? error : juce::String("That sound isn't there any more.") } }));
                return;
            }
            controller->engine.preview(audio);
            done(object({ { "seconds", audio->getNumSamples() / rate },
                          { "peaks", juce::Base64::toBase64(shape.data(), sizeof(float) * shape.size()) } }));
        });
    });
}

void EngineController::addFiles(const juce::Array<juce::File>& files, const juce::String& purpose, std::function<void(int)> done)
{
    if (files.isEmpty())
    {
        if (done)
            done(0);
        return;
    }

    struct Batch
    {
        int remaining = 0;
        std::vector<TrackPtr> loaded;
    };
    auto batch = std::make_shared<Batch>();
    batch->remaining = files.size();
    batch->loaded.resize(static_cast<size_t>(files.size()));

    const auto rate = engine.getSampleRate();
    juce::WeakReference<EngineController> self(this);
    pendingLoads += files.size();
    emit("transport", getTransportAsVar());

    for (auto i = 0; i < files.size(); ++i)
    {
        log("info", "Loading " + files[i].getFileName() + "...");
        loaders.addJob([self, file = files[i], i, rate, batch, purpose, done]
        {
            juce::String error;
            auto track = AudioEngine::loadFile(file, rate, error);

            juce::MessageManager::callAsync([self, i, track, error, batch, purpose, done]
            {
                auto* controller = self.get();
                if (controller == nullptr)
                    return;

                --controller->pendingLoads;
                batch->loaded[static_cast<size_t>(i)] = track;
                if (track == nullptr)
                    controller->log("error", error);
                if (--batch->remaining > 0)
                    return;

                juce::Array<juce::var> added;   // in the order they were chosen
                for (const auto& t : batch->loaded)
                    if (t != nullptr)
                        added.add(controller->describe(*controller->addSource(t)));
                if (!added.isEmpty())
                    controller->emit("imported", object({ { "purpose", purpose }, { "sources", added } }));
                controller->emit("transport", controller->getTransportAsVar());
                if (done)
                    done(added.size());
            });
        });
    }
}

void EngineController::importWithChooser(const juce::String& purpose)
{
    chooser = std::make_unique<juce::FileChooser>("Add audio files",
                                                  juce::File::getSpecialLocation(juce::File::userMusicDirectory),
                                                  audioFileWildcard());
    juce::WeakReference<EngineController> self(this);
    chooser->launchAsync(juce::FileBrowserComponent::openMode | juce::FileBrowserComponent::canSelectFiles
                             | juce::FileBrowserComponent::canSelectMultipleItems,
                         [self, purpose](const juce::FileChooser& fc)
                         {
                             if (auto* controller = self.get())
                                 controller->addFiles(fc.getResults(), purpose);
                         });
}

void EngineController::loadDemo()
{
    juce::Array<juce::var> added;
    for (auto& track : makeDemoTracks(engine.getSampleRate()))
        added.add(describe(*addSource(track)));
    emit("imported", object({ { "purpose", "demo" }, { "sources", added } }));
}

int EngineController::beginUpload(const juce::String& fileName)
{
    const auto folder = dataFolder().getChildFile("Imported");
    folder.createDirectory();

    // Keep only the file's own name, never a path from the page.
    auto safeName = juce::File::createLegalFileName(juce::File(fileName).getFileName());
    if (safeName.isEmpty())
        safeName = "audio";
    const auto file = folder.getNonexistentChildFile(juce::File(safeName).getFileNameWithoutExtension(),
                                                     juce::File(safeName).getFileExtension(), false);

    auto stream = std::make_unique<juce::FileOutputStream>(file);
    if (!stream->openedOk())
    {
        log("error", "Can't save " + safeName + " in " + folder.getFullPathName());
        return 0;
    }

    const auto id = nextUpload++;
    uploads[id] = Upload{ file, std::move(stream) };
    return id;
}

bool EngineController::appendUpload(int uploadId, const juce::String& base64)
{
    auto it = uploads.find(uploadId);
    if (it == uploads.end())
        return false;

    juce::MemoryOutputStream bytes;
    if (!juce::Base64::convertFromBase64(bytes, base64) || !it->second.stream->write(bytes.getData(), bytes.getDataSize()))
    {
        log("error", "Couldn't save " + it->second.file.getFileName());
        it->second.stream.reset();
        it->second.file.deleteFile();
        uploads.erase(it);
        return false;
    }
    return true;
}

void EngineController::finishUpload(int uploadId, const juce::String& purpose, std::function<void(int)> done)
{
    auto it = uploads.find(uploadId);
    if (it == uploads.end())
    {
        if (done)
            done(0);
        return;
    }

    const auto file = it->second.file;
    it->second.stream->flush();
    uploads.erase(it);   // closes the file
    addFiles({ file }, purpose, std::move(done));
}

juce::var EngineController::getPeaks(int id, int block)
{
    const auto found = sources.find(id);
    if (found == sources.end())
        return {};

    block = juce::jlimit(16, 65536, block);
    const auto& audio = *found->second->audio;
    const auto data = AudioEngine::peaks(audio, block);
    return object({ { "id", id },
                    { "block", block },
                    { "channels", audio.getNumChannels() },
                    { "sampleRate", engine.getSampleRate() },
                    { "data", juce::Base64::toBase64(data.data(), sizeof(float) * data.size()) } });
}

// ---------------------------------------------------------------------------------
// The song
// ---------------------------------------------------------------------------------
void EngineController::setSong(const juce::var& newSong, bool heard)
{
    if (!newSong.isObject())
        return;
    if (engine.isOffline())
    {
        waitingSong = newSong;   // a render is reading the song; apply this when it's done
        waitingHeard = waitingHeard || heard;
        return;
    }
    song = newSong;

    // ---- tracks ----
    TrackList list;
    juce::Array<int> restored;
    for (const auto& item : items(song, "tracks"))
    {
        const auto id = whole(item, "id");
        if (id <= 0)
            continue;
        auto track = engine.findTrack(id);
        if (track == nullptr)
        {
            track = std::make_shared<Track>();
            track->id = id;
            if (parkedRacks.count(id) > 0)
                restored.add(id);
        }
        track->name = item["name"].toString();
        track->gainDb = juce::jlimit(-60.0f, 12.0f, static_cast<float>(number(item, "db")));
        track->pan = juce::jlimit(-1.0f, 1.0f, static_cast<float>(number(item, "pan")));
        track->mute = flag(item, "mute");
        track->solo = flag(item, "solo");
        track->armed = flag(item, "arm");
        track->monitor = flag(item, "mon");
        track->input = juce::jlimit(0, 2, whole(item, "input"));
        list.push_back(track);

        // The built-in instrument, unless a plug-in has taken its place.
        const auto isInstrument = item["kind"].toString() == "inst";
        const auto sound = whole(item, "sound");
        const auto wanted = isInstrument ? sound : -1;
        const auto hasPlugin = track->rack != nullptr && track->rack->instrument != nullptr;
        const auto chops = isInstrument && item["chop"].isObject();
        if (isInstrument && !hasPlugin && (track->rack == nullptr || track->rack->builtIn == nullptr || track->builtInSound != wanted || track->chopper != chops))
        {
            auto rack = std::make_shared<Rack>();
            if (track->rack != nullptr)
                rack->inserts = track->rack->inserts;
            rack->builtIn = makeBuiltIn(sound, chops);
            engine.prepareRack(*rack);
            engine.setRack(track, rack);
        }
        track->builtInSound = wanted;
        track->chopper = chops;
        if (chops)
            updateChopper(*track, item);
    }

    const auto before = engine.getTracks();
    for (const auto& old : before)
        if (std::find(list.begin(), list.end(), old) == list.end() && old->rack != nullptr && old->rack->hasPlugins())
        {
            // Deleted: keep its plug-ins' settings so undo can bring them back.
            parkedRacks[old->id] = rackAsVar(*old, true);
            if (old->rack->instrument != nullptr)
                windows.erase(old->rack->instrument->id);
            for (const auto& slot : old->rack->inserts)
                windows.erase(slot->id);
        }
    compileFor(list);
    if (before != list)
    {
        engine.setTracks(list);
        engine.updateLatency();
        rackChanged();
    }
    for (const auto id : restored)
    {
        const auto saved = parkedRacks[id];
        parkedRacks.erase(id);
        restoreRack(id, saved);
    }

    // ---- time ----
    const auto rate = engine.getSampleRate();
    AudioEngine::Timing timing;
    timing.bpm = juce::jlimit(20.0, 400.0, number(song, "bpm", 120.0));
    timing.beatsPerBar = juce::jlimit(1, 16, whole(song, "bar", 4));
    const auto perBeat = rate * 60.0 / timing.bpm;
    const auto loop = song["loop"];
    timing.loop = flag(loop, "on");
    timing.loopStart = std::llround(juce::jmax(0.0, number(loop, "a")) * perBeat);
    timing.loopEnd = std::llround(number(loop, "b") * perBeat);
    timing.metronome = flag(song, "metro");
    if (song["mode"].toString() == "pattern")
        for (const auto& pattern : items(song, "patterns"))
            if (whole(pattern, "id") == whole(song, "pattern"))
                timing.patternLength = std::llround(juce::jmax(1, whole(pattern, "bars", 4)) * timing.beatsPerBar * perBeat);
    engine.setTiming(timing);
    engine.setLiveTrack(whole(song, "sel"));
    engine.setMasterDb(juce::jlimit(-60.0f, 12.0f, static_cast<float>(number(song, "master"))));

    markEdited(heard);
    emit("transport", getTransportAsVar());
}

// ---------------------------------------------------------------------------------
// The Chopper
// ---------------------------------------------------------------------------------
namespace
{
// Names a sound by what's in it, so a split is only ever done once.
juce::String fingerprint(const juce::AudioBuffer<float>& audio)
{
    auto hash = juce::uint64{ 14695981039346656037ull };
    auto add = [&hash](juce::uint32 v) { hash = (hash ^ v) * 1099511628211ull; };
    add(static_cast<juce::uint32>(audio.getNumSamples()));
    for (auto c = 0; c < audio.getNumChannels(); ++c)
        for (auto i = 0; i < audio.getNumSamples(); ++i)
        {
            juce::uint32 bits;
            const auto v = audio.getSample(c, i);
            std::memcpy(&bits, &v, sizeof(bits));
            add(bits);
        }
    return juce::String::toHexString(static_cast<juce::int64>(hash)).paddedLeft('0', 16);
}

juce::File stemPython()
{
   #if JUCE_WINDOWS
    return EngineController::stemFolder().getChildFile("python/Scripts/python.exe");
   #else
    return EngineController::stemFolder().getChildFile("python/bin/python");
   #endif
}

bool haveAiStems()
{
    return stemPython().existsAsFile() && EngineController::stemFolder().getChildFile("stems.py").existsAsFile();
}

// Runs the local model on `audio`, or finds the result from last time.
StemSetPtr splitWithAi(const AudioPtr& original, double originalRate, double rate, int length,
                       const std::function<bool(double)>& progress, juce::String& error)
{
    const auto cache = EngineController::stemFolder().getChildFile("Cache").getChildFile(fingerprint(*original));
    const std::array<const char*, 3> names{ "vocals", "bass", "drums" };
    auto have = [&] { return std::all_of(names.begin(), names.end(), [&](const char* n) { return cache.getChildFile(juce::String(n) + ".wav").existsAsFile(); }); };

    if (!have())
    {
        if (!haveAiStems())
        {
            error = "The AI splitter isn't installed yet. In a terminal, run: scripts/ss stems-install";
            return {};
        }
        constexpr auto modelRate = 44100.0;
        const auto at44 = toRate(original, originalRate, modelRate);
        juce::AudioBuffer<float> stereo(2, at44->getNumSamples());
        for (auto c = 0; c < 2; ++c)
            stereo.copyFrom(c, 0, *at44, juce::jmin(c, at44->getNumChannels() - 1), 0, at44->getNumSamples());
        // 24-bit can't go past full scale, so loud samples are turned down for the trip.
        const auto down = juce::jmin(1.0f, 0.99f / juce::jmax(1.0e-6f, stereo.getMagnitude(0, stereo.getNumSamples())));
        stereo.applyGain(down);
        const auto input = cache.getChildFile("input.wav");
        error = AudioEngine::writeWav(stereo, modelRate, input, 24);
        if (error.isNotEmpty())
            return {};

        juce::ChildProcess process;
        const auto home = EngineController::stemFolder();
        if (!process.start(juce::StringArray{ stemPython().getFullPathName(), home.getChildFile("stems.py").getFullPathName(),
                                              home.getChildFile("models").getFullPathName(), input.getFullPathName(), cache.getFullPathName() }))
        {
            error = "Couldn't start the AI splitter.";
            return {};
        }
        juce::String line, last;
        char buffer[256];
        for (;;)
        {
            const auto count = process.readProcessOutput(buffer, sizeof(buffer));
            if (count <= 0)
                break;
            for (auto i = 0; i < count; ++i)
            {
                if (buffer[i] != '\n')
                {
                    line += juce::String::charToString(static_cast<juce::juce_wchar>(static_cast<unsigned char>(buffer[i])));
                    continue;
                }
                if (line.startsWith("progress ") && !progress(line.fromFirstOccurrenceOf(" ", false, false).getDoubleValue() * 0.97))
                {
                    process.kill();
                    cache.deleteRecursively();
                    return {};
                }
                if (line.trim().isNotEmpty())
                    last = line.trim();
                line.clear();
            }
        }
        process.waitForProcessToFinish(5000);
        input.deleteFile();
        if (process.getExitCode() != 0 || !have())
        {
            error = "The AI splitter stopped: " + last;
            cache.deleteRecursively();
            return {};
        }
        if (down < 1.0f)
            cache.getChildFile("gain.txt").replaceWithText(juce::String(1.0 / down, 9));
    }

    const auto gainFile = cache.getChildFile("gain.txt");
    const auto up = gainFile.existsAsFile() ? gainFile.loadFileAsString().getFloatValue() : 1.0f;
    std::array<AudioPtr, 3> parts;
    for (size_t n = 0; n < 3; ++n)
    {
        const auto track = AudioEngine::loadFile(cache.getChildFile(juce::String(names[n]) + ".wav"), rate, error);
        if (track == nullptr)
            return {};
        auto fitted = std::make_shared<juce::AudioBuffer<float>>(track->audio->getNumChannels(), length);
        fitted->clear();
        for (auto c = 0; c < fitted->getNumChannels(); ++c)
            fitted->copyFrom(c, 0, *track->audio, c, 0, juce::jmin(length, track->audio->getNumSamples()));
        fitted->applyGain(up);
        parts[n] = fitted;
    }
    auto set = std::make_shared<StemSet>();
    set->vocals = parts[0];
    set->bass = parts[1];
    set->drums = parts[2];
    set->ai = true;
    return set;
}
}

juce::File EngineController::stemFolder() { return dataFolder().getChildFile("Stem splitter"); }

std::unique_ptr<BuiltInInstrument> EngineController::makeBuiltIn(int sound, bool chopper) const
{
    const auto found = sources.find(sound);
    if (found == sources.end())
        return makeViceKeys();
    if (chopper)
        return std::make_unique<Chopper>(found->second);
    return makeSampler(found->second);
}

// Hands a chopper its pads and knobs from the song. docs/SONG.md lists the fields.
void EngineController::updateChopper(const Track& track, const juce::var& item)
{
    auto* chopper = track.rack != nullptr ? dynamic_cast<Chopper*>(track.rack->builtIn.get()) : nullptr;
    const auto chop = item["chop"];
    const auto source = whole(item, "sound");
    if (chopper == nullptr || sources.count(source) == 0)
        return;

    const auto rate = engine.getSampleRate();
    ChopSettings s;
    const auto own = number(chop, "bpm"), tempo = juce::jlimit(20.0, 400.0, number(song, "bpm", 120.0));
    s.speed = juce::jlimit(0.125, 8.0, flag(chop, "sync") && own > 0.0 ? tempo / own : number(chop, "speed", 1.0));
    s.semitones = juce::jlimit(-24.0f, 24.0f, static_cast<float>(number(chop, "shift")));
    s.vinyl = flag(chop, "vinyl");
    s.poly = flag(chop, "poly");
    s.keys = flag(chop, "keys");
    s.selected = juce::jlimit(0, ChopSettings::padCount - 1, whole(chop, "sel"));
    const auto& levels = items(chop, "stems");
    for (auto n = 0; n < 4 && n < levels.size(); ++n)
        s.stems[static_cast<size_t>(n)] = juce::jlimit(0.0f, 2.0f, static_cast<float>(static_cast<double>(levels[n])));
    const auto& pads = items(chop, "pads");
    for (auto n = 0; n < ChopSettings::padCount && n < pads.size(); ++n)
    {
        const auto& from = pads[n];
        auto& pad = s.pads[static_cast<size_t>(n)];
        pad.used = from.isObject();
        if (!pad.used)
            continue;
        pad.from = std::llround(juce::jmax(0.0, number(from, "a")) * rate);
        pad.to = std::llround(juce::jmax(0.0, number(from, "b")) * rate);
        pad.semitones = juce::jlimit(-24.0f, 24.0f, static_cast<float>(number(from, "st")));
        pad.speed = juce::jlimit(0.25, 4.0, number(from, "sp", 1.0));
        pad.gain = juce::Decibels::decibelsToGain(juce::jlimit(-48.0f, 12.0f, static_cast<float>(number(from, "db"))), -48.0f);
        pad.pan = juce::jlimit(-1.0f, 1.0f, static_cast<float>(number(from, "pan")));
        pad.reverse = flag(from, "rev");
        pad.gate = flag(from, "gate");
    }
    chopper->setSettings(s);

    const auto ai = flag(chop, "ai");
    const auto set = stemSets.find({ source, ai });
    chopper->setStems(set != stemSets.end() ? set->second : nullptr);
    // A song that uses stems splits its sample again when it's opened. Once: not after a failure.
    const auto mixed = std::any_of(s.stems.begin(), s.stems.end(), [&](float v) { return !juce::approximatelyEqual(v, s.stems[0]); });
    if (mixed && set == stemSets.end() && splitting.count({ source, ai }) == 0)
        splitStems(source, ai ? "ai" : "quick");
}

void EngineController::chopInfo(int id, std::function<void(juce::var)> done)
{
    auto answer = [done](const SampleInfo& info)
    {
        juce::Array<juce::var> hits;
        for (const auto& onset : info.onsets)
            hits.add(juce::Array<juce::var>{ onset.at, onset.strength });
        done(object({ { "bpm", info.bpm }, { "beat", info.beat }, { "bpmConfidence", info.bpmConfidence },
                      { "key", info.key }, { "keyConfidence", info.keyConfidence }, { "hits", hits } }));
    };
    if (const auto known = sampleInfo.find(id); known != sampleInfo.end())
        return answer(*known->second);
    const auto found = sources.find(id);
    if (found == sources.end())
        return done(juce::var());

    juce::WeakReference<EngineController> self(this);
    loaders.addJob([self, source = found->second, rate = engine.getSampleRate(), answer, done, id]
    {
        auto info = std::make_shared<const SampleInfo>(analyseSample(*source->audio, rate));
        juce::MessageManager::callAsync([self, source, info, answer, done, id]
        {
            if (auto* controller = self.get())
            {
                const auto now = controller->sources.find(id);
                if (now == controller->sources.end() || now->second->original != source->original)
                    return done(juce::var());        // another song was opened meanwhile
                controller->sampleInfo[id] = info;
                answer(*info);
            }
        });
    });
}

juce::var EngineController::chopPicks(int id, const juce::var& options) const
{
    juce::Array<juce::var> list;
    const auto known = sampleInfo.find(id);
    if (known == sampleInfo.end())
        return list;
    std::vector<double> keep;
    for (const auto& t : items(options, "keep"))
        keep.push_back(static_cast<double>(t));
    for (const auto t : pickChops(*known->second, juce::jlimit(1, 32, whole(options, "count", 32)), juce::jmax(0, whole(options, "round")), keep))
        list.add(t);
    return list;
}

void EngineController::stemEvent(int id, bool ai, const juce::String& state, double progress, const juce::String& error)
{
    emit("stems", object({ { "src", id }, { "how", ai ? "ai" : "quick" }, { "state", state }, { "progress", progress }, { "error", error } }));
}

void EngineController::splitStems(int id, const juce::String& how)
{
    const auto ai = how == "ai";
    const auto which = std::pair{ id, ai };
    const auto found = sources.find(id);
    if (found == sources.end())
        return;
    if (stemSets.count(which) > 0)
        return stemEvent(id, ai, "ready", 1.0);
    if (const auto busy = splitting.find(which); busy != splitting.end() && busy->second != nullptr)
        return;

    auto stop = std::make_shared<std::atomic<bool>>(false);
    splitting[which] = stop;
    stemEvent(id, ai, "working", 0.0);
    juce::WeakReference<EngineController> self(this);
    splitter.addJob([self, source = found->second, rate = engine.getSampleRate(), stop, id, ai]
    {
        auto told = 0.0;
        auto progress = [&](double p)
        {
            if (p - told >= 0.01)
            {
                told = p;
                juce::MessageManager::callAsync([self, id, ai, p, stop]
                {
                    if (auto* controller = self.get(); controller != nullptr && !*stop)
                        controller->stemEvent(id, ai, "working", p);
                });
            }
            return !stop->load();
        };
        juce::String error;
        const auto set = *stop ? StemSetPtr()
                         : ai  ? splitWithAi(source->original, source->originalRate, rate, source->audio->getNumSamples(), progress, error)
                               : splitQuick(*source->audio, rate, progress);
        juce::MessageManager::callAsync([self, set, error, stop, source, id, ai]
        {
            auto* controller = self.get();
            if (controller == nullptr || *stop)
                return;
            const auto now = controller->sources.find(id);
            if (now == controller->sources.end() || now->second->original != source->original)
                return;
            if (set == nullptr)
            {
                controller->splitting[{ id, ai }] = nullptr;     // tried: only the button tries again
                controller->log("error", error);
                controller->stemEvent(id, ai, "failed", 0.0, error);
                return;
            }
            controller->splitting.erase({ id, ai });
            if (set->vocals->getNumSamples() != now->second->audio->getNumSamples())
                return controller->splitStems(id, ai ? "ai" : "quick");   // the sound card changed speed meanwhile
            controller->stemsReady(id, ai, set);
        });
    });
}

void EngineController::cancelStems(int id)
{
    for (const auto ai : { false, true })
        if (const auto busy = splitting.find({ id, ai }); busy != splitting.end() && busy->second != nullptr)
        {
            *busy->second = true;
            busy->second = nullptr;
            stemEvent(id, ai, "failed", 0.0, {});
        }
}

void EngineController::stemsReady(int id, bool ai, StemSetPtr set)
{
    stemSets[{ id, ai }] = std::move(set);
    log("info", juce::String(ai ? "AI" : "Quick") + " stems ready for " + sources[id]->name);
    stemEvent(id, ai, "ready", 1.0);
    if (!engine.isOffline())
        for (const auto& item : items(song, "tracks"))
            if (whole(item, "sound") == id && item["chop"].isObject())
                if (const auto track = engine.findTrack(whole(item, "id")))
                    updateChopper(*track, item);
    markEdited(true);
}

void EngineController::stemsToTracks(int id, bool ai)
{
    const auto found = sources.find(id);
    const auto set = stemSets.find({ id, ai });
    if (found == sources.end() || set == stemSets.end())
        return;
    juce::WeakReference<EngineController> self(this);
    splitter.addJob([self, source = found->second, stems = set->second, rate = engine.getSampleRate(), ai]
    {
        auto melody = *source->audio;
        for (const auto& part : { stems->vocals, stems->bass, stems->drums })
            for (auto c = 0; c < melody.getNumChannels(); ++c)
                melody.addFrom(c, 0, *part, juce::jmin(c, part->getNumChannels() - 1), 0, melody.getNumSamples(), -1.0f);
        const auto name = juce::File::createLegalFileName(source->name);
        const auto folder = juce::File::getSpecialLocation(juce::File::userMusicDirectory).getChildFile("Seeing Sounds").getChildFile("Stems").getChildFile(name);
        juce::Array<juce::File> files;
        juce::String error;
        for (const auto& [part, audio] : { std::pair<const char*, const juce::AudioBuffer<float>*>{ "vocals", stems->vocals.get() }, { "melody", &melody }, { "bass", stems->bass.get() }, { "drums", stems->drums.get() } })
        {
            const auto file = folder.getChildFile(name + " " + part + (ai ? " (AI split)" : " (quick split)") + ".wav");
            if (error.isEmpty())
                error = AudioEngine::writeWav(*audio, rate, file, 24);
            files.add(file);
        }
        juce::MessageManager::callAsync([self, files, error]
        {
            if (auto* controller = self.get())
            {
                if (error.isEmpty())
                    controller->addFiles(files, "stems");
                else
                    controller->log("error", "Couldn't save the stems: " + error);
            }
        });
    });
}

juce::var EngineController::getChopperStatus(int trackId) const
{
    const auto track = engine.findTrack(trackId);
    const auto* chopper = track != nullptr && track->rack != nullptr ? dynamic_cast<Chopper*>(track->rack->builtIn.get()) : nullptr;
    const auto now = chopper != nullptr ? chopper->getNow() : Chopper::Now{};
    return object({ { "pad", now.pad }, { "seconds", now.seconds }, { "ai", haveAiStems() } });
}

// Turns beats into samples: where each clip sits and when each note starts and stops.
void EngineController::compileFor(const TrackList& list)
{
    const auto rate = engine.getSampleRate();
    const auto bpm = juce::jlimit(20.0, 400.0, number(song, "bpm", 120.0));
    const auto bar = juce::jlimit(1, 16, whole(song, "bar", 4));
    const auto perBeat = rate * 60.0 / bpm;
    auto samples = [perBeat](double beats) { return static_cast<juce::int64>(std::llround(beats * perBeat)); };

    std::map<int, std::shared_ptr<TrackContent>> contents;
    for (const auto& track : list)
        contents[track->id] = std::make_shared<TrackContent>();

    for (const auto& item : items(song, "clips"))
    {
        const auto content = contents.find(whole(item, "track"));
        const auto source = sources.find(whole(item, "src"));
        if (content == contents.end() || source == sources.end() || flag(item, "mute"))
            continue;
        Clip clip;
        clip.source = source->second;
        clip.start = samples(juce::jmax(0.0, number(item, "start")));
        clip.offset = std::llround(juce::jmax(0.0, number(item, "off")) * rate);
        clip.length = juce::jmin<juce::int64>(std::llround(number(item, "len") * rate), clip.source->audio->getNumSamples() - clip.offset);
        clip.fadeIn = std::llround(juce::jmax(0.0, number(item, "fi")) * rate);
        clip.fadeOut = std::llround(juce::jmax(0.0, number(item, "fo")) * rate);
        clip.gain = juce::Decibels::decibelsToGain(juce::jlimit(-60.0f, 24.0f, static_cast<float>(number(item, "gain"))));
        if (clip.length <= 0)
            continue;
        content->second->end = juce::jmax(content->second->end, clip.start + clip.length);
        content->second->clips.push_back(std::move(clip));
    }

    // Notes as (start, end) in beats, gathered per track, then put in playing order.
    struct Note { double on, off; int pitch, velocity; };
    auto gather = [&](const juce::var& pattern, double at, double from, double length, std::map<int, std::vector<Note>>& out)
    {
        const auto patternBeats = static_cast<double>(juce::jmax(1, whole(pattern, "bars", 4)) * bar);
        for (auto lap = std::floor(from / patternBeats); lap * patternBeats < from + length; lap += 1.0)
            for (const auto& item : items(pattern, "notes"))
            {
                const auto t = number(item, "t");
                if (t >= patternBeats)
                    continue;
                const auto on = t + lap * patternBeats;
                if (on < from - 1.0e-9 || on >= from + length - 1.0e-9)
                    continue;
                const auto off = juce::jmin(on + juce::jmax(0.01, number(item, "d", 0.25)), from + length);
                out[whole(item, "tr")].push_back({ at + on - from, at + off - from, juce::jlimit(0, 127, whole(item, "p", 60)),
                                                   juce::jlimit(1, 127, juce::roundToInt(number(item, "v", 0.8) * 127.0)) });
            }
    };
    auto order = [&](std::vector<Note> notes)
    {
        std::vector<NoteEvent> events;
        std::stable_sort(notes.begin(), notes.end(), [](const Note& a, const Note& b) { return a.on < b.on; });
        std::array<size_t, 128> lastEnd;
        lastEnd.fill(static_cast<size_t>(-1));
        for (const auto& note : notes)
        {
            const auto on = samples(note.on);
            const auto pitch = static_cast<size_t>(note.pitch);
            if (lastEnd[pitch] != static_cast<size_t>(-1))   // the same key again: let go first
                events[lastEnd[pitch]].at = juce::jmin(events[lastEnd[pitch]].at, on);
            events.push_back({ on, true, static_cast<juce::uint8>(note.pitch), static_cast<juce::uint8>(note.velocity) });
            events.push_back({ juce::jmax(on + 1, samples(note.off) - 1), false, static_cast<juce::uint8>(note.pitch), 0 });
            lastEnd[pitch] = events.size() - 1;
        }
        std::stable_sort(events.begin(), events.end(), [](const NoteEvent& a, const NoteEvent& b)
        {
            return a.at != b.at ? a.at < b.at : !a.on && b.on;
        });
        return events;
    };

    std::map<int, std::vector<Note>> inSong, inPattern;
    auto lastBlock = 0.0;
    for (const auto& pattern : items(song, "patterns"))
    {
        const auto id = whole(pattern, "id");
        if (id == whole(song, "pattern"))
            gather(pattern, 0.0, 0.0, juce::jmax(1, whole(pattern, "bars", 4)) * bar, inPattern);
        for (const auto& block : items(song, "blocks"))
            if (whole(block, "pat") == id && !flag(block, "mute"))
            {
                const auto start = juce::jmax(0.0, number(block, "start")), length = number(block, "len");
                gather(pattern, start, juce::jmax(0.0, number(block, "off")), length, inSong);
                lastBlock = juce::jmax(lastBlock, start + length);
            }
    }
    for (auto& [id, content] : contents)
    {
        content->song = order(inSong[id]);
        content->pattern = order(inPattern[id]);
        if (!content->song.empty())
            content->end = juce::jmax(content->end, samples(lastBlock));   // the song lasts to the end of the last block
    }

    for (const auto& track : list)
        engine.setContent(track, contents[track->id]);
}

// The sound card changed speed: convert every sound, then work the song out again.
void EngineController::rateChanged()
{
    const auto rate = engine.getSampleRate();
    for (auto& [id, source] : sources)
    {
        auto converted = std::make_shared<Source>(*source);
        converted->audio = toRate(source->original, source->originalRate, rate);
        source = converted;
    }
    stemSets.clear();                              // made at the old speed; they're split again if they're in use
    for (const auto& track : engine.getTracks())   // samplers hold their sound, so make them again
        track->builtInSound = -2;
    if (song.isObject())
        setSong(song, true);
    emit("sources", getSourcesAsVar());
    emit("device", getDeviceAsVar());
}

void EngineController::markEdited(bool heard)
{
    unsaved = true;
    lastEdit = juce::Time::getMillisecondCounterHiRes();
    if (heard)
    {
        ++edit;
        scheduleAnalysis();
    }
}

juce::var EngineController::getTransportAsVar() const
{
    return object({ { "playing", engine.isPlaying() },
                    { "recording", engine.isRecording() },
                    { "position", engine.getPositionSeconds() },
                    { "duration", engine.getLengthSeconds() },
                    { "sampleRate", engine.getSampleRate() },
                    { "loading", pendingLoads + pluginsLoading },
                    { "rendering", rendering } });
}

juce::var EngineController::getMetersAsVar()
{
    juce::Array<juce::var> list;
    for (const auto& meter : engine.readMeters())
        list.add(object({ { "id", meter.id }, { "left", meter.left }, { "right", meter.right }, { "input", meter.input } }));
    return object({ { "tracks", list }, { "load", engine.getLoad() } });
}

juce::var EngineController::getStateAsVar() const
{
    return object({ { "song", song },
                    { "sources", getSourcesAsVar() },
                    { "racks", getRacksAsVar() },
                    { "transport", getTransportAsVar() },
                    { "device", getDeviceAsVar() },
                    { "project", project.getFileNameWithoutExtension() } });
}

bool EngineController::setTrack(int id, const juce::var& changes)
{
    auto track = engine.findTrack(id);
    if (track == nullptr || id == 0)
        return false;

    if (changes.hasProperty("db"))   track->gainDb = juce::jlimit(-60.0f, 12.0f, static_cast<float>(changes["db"]));
    if (changes.hasProperty("pan"))  track->pan = juce::jlimit(-1.0f, 1.0f, static_cast<float>(changes["pan"]));
    if (changes.hasProperty("mute")) track->mute = static_cast<bool>(changes["mute"]);
    if (changes.hasProperty("solo")) track->solo = static_cast<bool>(changes["solo"]);
    if (changes.hasProperty("mon"))  track->monitor = static_cast<bool>(changes["mon"]);
    return true;
}

void EngineController::setMasterDb(float db) { engine.setMasterDb(juce::jlimit(-60.0f, 12.0f, db)); }

// ---------------------------------------------------------------------------------
// Playing and recording
// ---------------------------------------------------------------------------------
void EngineController::togglePlay()
{
    if (engine.isPlaying())
        pause();
    else if (!engine.isOffline())
        engine.play();
    emit("transport", getTransportAsVar());
}

void EngineController::pause()
{
    if (engine.isRecording())
        stopRecording();
    else
        engine.pause();
}

void EngineController::playNote(int trackId, int pitch, float velocity)
{
    engine.setLiveTrack(trackId);
    auto message = velocity > 0.0f ? juce::MidiMessage::noteOn(1, juce::jlimit(0, 127, pitch), juce::jlimit(0.0f, 1.0f, velocity))
                                   : juce::MidiMessage::noteOff(1, juce::jlimit(0, 127, pitch));
    message.setTimeStamp(juce::Time::getMillisecondCounterHiRes() * 0.001);
    engine.getLiveMidi().addMessageToQueue(message);
}

void EngineController::record(double beat, int countInBars, std::function<void(juce::String)> done)
{
    if (engine.isRecording() || engine.isOffline())
    {
        done(engine.isOffline() ? "Wait for the render to finish first." : "Already recording.");
        return;
    }

    auto begin = [this, beat, countInBars, done]
    {
        TrackList armed;
        for (const auto& track : engine.getTracks())
            if (track->armed && track->builtInSound == -1)
                armed.push_back(track);

        const auto rate = engine.getSampleRate();
        const auto folder = recordingsFolder();
        if (!armed.empty() && !folder.createDirectory())
        {
            done("Can't create the folder " + folder.getFullPathName());
            return;
        }

        for (const auto& track : armed)
        {
            auto recorder = std::make_shared<Recorder>();
            recorder->input = track->input;
            recorder->channels = track->input == 2 ? 2 : 1;
            const auto name = juce::File::createLegalFileName(track->name).trim();
            recorder->file = folder.getNonexistentChildFile((name.isEmpty() ? juce::String("Take") : name)
                                                                + juce::Time::getCurrentTime().formatted(" %Y-%m-%d %H.%M.%S"), ".wav");
            std::unique_ptr<juce::OutputStream> stream = recorder->file.createOutputStream();
            juce::WavAudioFormat wav;
            auto writer = stream != nullptr ? wav.createWriterFor(stream, juce::AudioFormatWriterOptions{}
                                                                              .withSampleRate(rate)
                                                                              .withNumChannels(recorder->channels)
                                                                              .withBitsPerSample(24))
                                            : nullptr;
            if (writer == nullptr)
            {
                for (const auto& t : armed)
                    engine.setRecorder(t, {});
                done("Can't write to " + recorder->file.getFullPathName());
                return;
            }
            recorder->writer = std::make_unique<juce::AudioFormatWriter::ThreadedWriter>(writer.release(), diskThread, 1 << 17);
            engine.setRecorder(track, recorder);
        }

        const auto timing = engine.getTiming();
        const auto perBeat = rate * 60.0 / timing.bpm;
        recordFromBeat = juce::jmax(0.0, beat);
        recordFrom = std::llround(recordFromBeat * perBeat);
        engine.startRecording(recordFrom, std::llround(countInBars * timing.beatsPerBar * perBeat));
        log("info", "Recording " + (armed.empty() ? juce::String("notes") : juce::String(armed.size()) + (armed.size() == 1 ? " track" : " tracks")));
        emit("transport", getTransportAsVar());
        done({});
    };

    auto needsInput = false;
    for (const auto& track : engine.getTracks())
        needsInput = needsInput || (track->armed && track->builtInSound == -1);
    if (!needsInput)
    {
        begin();
        return;
    }
    openInputs([begin, done](juce::String error)
    {
        if (error.isNotEmpty())
            done(error);
        else
            begin();
    });
}

void EngineController::stopRecording()
{
    const auto patternMode = engine.getTiming().patternLength > 0;
    const auto patternLength = engine.getTiming().patternLength;
    engine.stopRecording();
    const auto rate = engine.getSampleRate();
    const auto perBeat = rate * 60.0 / engine.getTiming().bpm;

    // How late your voice lands: you hear the song after the output delay (and any
    // plug-in delay), and your voice comes back after the input delay.
    auto late = static_cast<double>(engine.getLatencySamples()) + recordOffsetMs * 0.001 * rate;
    if (auto* device = devices.getCurrentAudioDevice())
        late += device->getInputLatencyInSamples() + device->getOutputLatencyInSamples() + 2.0 * device->getCurrentBufferSizeSamples();
    const auto trim = static_cast<juce::int64>(juce::jmax(0.0, late));

    for (const auto& track : engine.getTracks())
    {
        auto recorder = track->recorder;
        if (recorder == nullptr)
            continue;
        engine.setRecorder(track, {});
        recorder->writer.reset();   // waits for the last of it to reach the disk

        if (recorder->written <= trim)
        {
            recorder->file.deleteFile();   // stopped before anything was sung
            continue;
        }
        if (recorder->dropped)
            log("error", "The disk couldn't keep up, so this take has gaps: " + recorder->file.getFileName());

        juce::String error;
        auto take = AudioEngine::loadFile(recorder->file, rate, error);
        if (take == nullptr)
        {
            log("error", "The take was saved but couldn't be read back: " + error);
            continue;
        }
        const auto source = addSource(take);
        const auto offset = static_cast<double>(trim) / rate;
        emit("take", object({ { "track", track->id },
                              { "source", describe(*source) },
                              { "start", recordFromBeat },
                              { "off", offset },
                              { "len", source->audio->getNumSamples() / rate - offset } }));
        log("info", "Saved " + recorder->file.getFullPathName());
    }

    // Notes played on a keyboard while recording.
    const auto played = engine.takeLiveNotes();
    juce::Array<juce::var> notes;
    for (size_t i = 0; i < played.size(); ++i)
    {
        if (!played[i].on)
            continue;
        auto length = perBeat * 0.25;
        for (auto j = i + 1; j < played.size(); ++j)
            if (played[j].pitch == played[i].pitch)
            {
                length = static_cast<double>(played[j].at - played[i].at);
                if (length < 0.0)   // held across the end of the pattern
                    length += static_cast<double>(patternLength);
                break;
            }
        notes.add(object({ { "p", static_cast<int>(played[i].pitch) },
                           { "t", static_cast<double>(played[i].at) / perBeat },
                           { "d", juce::jmax(0.05, length / perBeat) },
                           { "v", played[i].velocity / 127.0 } }));
    }
    if (!notes.isEmpty())
        emit("notes", object({ { "pattern", patternMode }, { "start", recordFromBeat }, { "notes", notes } }));
    emit("transport", getTransportAsVar());
}

// ---------------------------------------------------------------------------------
// Rendering, export and analysis
// ---------------------------------------------------------------------------------
void EngineController::withMix(const juce::String& why, std::function<void(Mix)> use)
{
    const auto plugins = engine.hasPlugins();
    const auto now = juce::Time::getMillisecondCounterHiRes();
    // Turning a plug-in's knob doesn't tell us anything, so don't trust an old render through them.
    if (cachedMix != nullptr && cachedEdit == edit && (!plugins || now - cachedAt < 4000.0))
    {
        use(cachedMix);
        return;
    }

    waitingForMix.push_back(std::move(use));
    if (rendering)
        return;
    rendering = true;
    if (engine.isPlaying() && plugins)
        pause();
    if (plugins)
    {
        engine.beginOffline();
        emit("render", object({ { "why", why }, { "progress", 0.0 } }));
        emit("transport", getTransportAsVar());
    }

    juce::WeakReference<EngineController> self(this);
    const auto started = edit;
    renderer.addJob([self, this, plugins, why, started]
    {
        auto told = juce::Time::getMillisecondCounter();
        const std::function<bool(double)> progress = [self, this, why, &told](double done)
        {
            if (closing)
                return false;
            if (juce::Time::getMillisecondCounter() - told > 100)
            {
                told = juce::Time::getMillisecondCounter();
                juce::MessageManager::callAsync([self, why, done]
                {
                    if (auto* controller = self.get())
                        controller->emit("render", object({ { "why", why }, { "progress", done } }));
                });
            }
            return true;
        };
        auto mix = std::make_shared<const juce::AudioBuffer<float>>(plugins ? engine.renderLive(progress) : engine.renderMix());

        juce::MessageManager::callAsync([self, mix, plugins, started]
        {
            auto* controller = self.get();
            if (controller == nullptr)
                return;
            controller->rendering = false;
            if (plugins)
            {
                controller->engine.endOffline();
                controller->emit("render", object({ { "progress", 1.0 } }));
                controller->emit("transport", controller->getTransportAsVar());
            }
            controller->cachedMix = mix;
            controller->cachedEdit = started;
            controller->cachedAt = juce::Time::getMillisecondCounterHiRes();

            const auto users = std::exchange(controller->waitingForMix, {});
            for (const auto& user : users)
                user(mix);
            if (controller->waitingSong.isObject())
                controller->setSong(std::exchange(controller->waitingSong, juce::var()), std::exchange(controller->waitingHeard, false));
        });
    });
}

void EngineController::exportWithChooser()
{
    const auto name = project != juce::File() ? project.getFileNameWithoutExtension() : juce::String("Seeing Sounds mix");
    chooser = std::make_unique<juce::FileChooser>("Export mix",
                                                  juce::File::getSpecialLocation(juce::File::userMusicDirectory).getChildFile(name + ".wav"),
                                                  "*.wav");
    juce::WeakReference<EngineController> self(this);
    chooser->launchAsync(juce::FileBrowserComponent::saveMode | juce::FileBrowserComponent::canSelectFiles
                             | juce::FileBrowserComponent::warnAboutOverwriting,
                         [self](const juce::FileChooser& fc)
                         {
                             auto* controller = self.get();
                             const auto file = fc.getResult();
                             if (controller != nullptr && file != juce::File())
                                 controller->exportTo(file.withFileExtension(".wav"));
                         });
}

void EngineController::exportTo(const juce::File& file, std::function<void(juce::String)> done)
{
    log("info", "Exporting " + file.getFileName() + "...");
    juce::WeakReference<EngineController> self(this);
    withMix("Exporting", [self, file, done](Mix mix)
    {
        auto* controller = self.get();
        if (controller == nullptr)
            return;
        const auto error = AudioEngine::writeWav(*mix, controller->engine.getSampleRate(), file, 24);
        if (error.isEmpty())
            controller->log("info", "Exported " + file.getFullPathName());
        else
            controller->log("error", "Export failed: " + error);
        if (done)
            done(error);
    });
}

juce::var EngineController::readScope(juce::int64 since, int maxSamples)
{
    maxSamples = juce::jlimit(1, 16384, maxSamples);
    std::vector<float> samples(static_cast<size_t>(maxSamples * 2));
    const auto count = engine.readScopeSince(since, samples.data(), samples.data() + maxSamples, maxSamples);
    if (count < maxSamples)   // close the gap so left and right sit back to back
        std::copy_n(samples.data() + maxSamples, count, samples.data() + count);

    auto* result = new juce::DynamicObject();
    result->setProperty("total", static_cast<double>(since));
    result->setProperty("count", count);
    result->setProperty("data", juce::Base64::toBase64(samples.data(), sizeof(float) * static_cast<size_t>(count) * 2));
    return juce::var(result);
}

void EngineController::mixBegin(std::function<void(juce::var)> done)
{
    juce::WeakReference<EngineController> self(this);
    withMix("Sending the mix to Infinity", [self, done](Mix mix)
    {
        if (auto* controller = self.get())
        {
            controller->mixForPage = mix;
            done(object({ { "frames", mix->getNumSamples() }, { "channels", 2 }, { "sampleRate", controller->engine.getSampleRate() } }));
        }
    });
}

juce::var EngineController::mixChunk(int start, int count)
{
    if (mixForPage == nullptr)
        return {};
    const auto frames = mixForPage->getNumSamples();
    start = juce::jlimit(0, frames, start);
    count = juce::jlimit(0, juce::jmin(1 << 20, frames - start), count);

    std::vector<std::int16_t> pcm(static_cast<size_t>(count) * 2);
    for (auto c = 0; c < 2; ++c)
    {
        const auto* in = mixForPage->getReadPointer(c, start);
        for (auto i = 0; i < count; ++i)
            pcm[static_cast<size_t>(i * 2 + c)] = static_cast<std::int16_t>(std::lrint(juce::jlimit(-1.0f, 1.0f, in[i]) * 32767.0f));
    }
    if (start + count >= frames)
        mixForPage.reset();
    return juce::Base64::toBase64(pcm.data(), pcm.size() * sizeof(std::int16_t));
}

void EngineController::scheduleAnalysis()
{
    ++analysisGeneration;   // cancels a run in progress
    if (engine.hasPlugins())
    {
        // Measuring would have to stop the music and play it all through the plug-ins.
        analysisDue = 0.0;
        emit("stale", juce::var());
        return;
    }
    analysisDue = juce::Time::getMillisecondCounterHiRes() + 600.0;
    if (!isTimerRunning())
        startTimerHz(30);
}

void EngineController::measure()
{
    ++analysisGeneration;
    startAnalysis();
}

void EngineController::startAnalysis()
{
    analysisDue = 0.0;
    if (engine.getLengthSamples() == 0)
    {
        emit("analysis", juce::var());
        return;
    }
    emit("measuring", juce::var());
    juce::WeakReference<EngineController> self(this);
    withMix("Measuring loudness", [self](Mix mix)
    {
        if (auto* controller = self.get())
            controller->analyse(mix);
    });
}

void EngineController::analyse(Mix mix)
{
    if (mix == nullptr || mix->getNumSamples() == 0)
        return;
    const auto generation = ++analysisGeneration;
    juce::WeakReference<EngineController> self(this);
    const auto rate = engine.getSampleRate();
    auto* generationRef = &analysisGeneration;

    analyser.addJob([self, mix, rate, generation, generationRef]
    {
        auto stale = [generationRef, generation] { return generationRef->load() != generation; };
        if (stale())
            return;

        auto result = std::make_shared<MixAnalysis>(analyseMix(*mix, rate, stale));
        if (result->cancelled || stale())
            return;

        juce::MessageManager::callAsync([self, result, generation]
        {
            auto* controller = self.get();
            if (controller == nullptr || controller->analysisGeneration.load() != generation)
                return;

            auto number = [](double v) { return std::isfinite(v) ? juce::var(v) : juce::var(); };
            auto floats = [](const std::vector<float>& v) { return juce::Base64::toBase64(v.data(), sizeof(float) * v.size()); };

            auto* sg = new juce::DynamicObject();
            sg->setProperty("W", result->spectrogramWidth);
            sg->setProperty("H", result->spectrogramHeight);
            sg->setProperty("data", juce::Base64::toBase64(result->spectrogram.data(), result->spectrogram.size()));

            auto* a = new juce::DynamicObject();
            a->setProperty("M", floats(result->momentary));
            a->setProperty("S", floats(result->shortTerm));
            a->setProperty("I", number(result->integrated));
            a->setProperty("LRA", number(result->range));
            a->setProperty("tp", number(result->truePeak));
            a->setProperty("sg", juce::var(sg));
            a->setProperty("ms", result->milliseconds);
            controller->log("info", "Measured the mix in " + juce::String(juce::roundToInt(result->milliseconds)) + " ms");
            controller->emit("analysis", juce::var(a));
        });
    });
}

// ---------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------
void EngineController::emit(const juce::String& type, const juce::var& payload)
{
    if (onEvent)
        onEvent(type, payload);
}

void EngineController::log(const juce::String& level, const juce::String& message)
{
    auto* entry = new juce::DynamicObject();
    entry->setProperty("level", level);
    entry->setProperty("msg", message);
    entry->setProperty("at", juce::Time::getCurrentTime().toISO8601(true));
    emit("log", juce::var(entry));

    if (!onEvent)
        std::cerr << "[" << level << "] " << message << std::endl;
}

void EngineController::timerCallback()
{
    const auto now = juce::Time::getMillisecondCounterHiRes();
    if (analysisDue > 0.0 && now >= analysisDue)
        startAnalysis();

    // Tell the UI when playback starts or stops (including at the end of the song),
    // and keep the playhead moving about ten times a second while it plays.
    const auto playing = engine.isPlaying();
    const auto position = engine.getPositionSamples();
    const auto tenth = static_cast<juce::int64>(engine.getSampleRate() / 10.0);
    if (playing != lastPlaying || (playing && std::abs(position - lastPosition) >= tenth)
        || (!playing && position != lastPosition))
    {
        lastPlaying = playing;
        lastPosition = position;
        emit("transport", getTransportAsVar());
    }

    // The waveform of a take, as it's sung.
    if (engine.isRecording())
        for (const auto& track : engine.getTracks())
            if (const auto recorder = track->recorder)
            {
                std::vector<float> fresh;
                recorder->peakFifo.read(recorder->peakFifo.getNumReady())
                    .forEach([&](int index) { fresh.push_back(recorder->peaks[static_cast<size_t>(index)]); });
                if (!fresh.empty())
                    emit("recpeaks", object({ { "track", track->id },
                                              { "start", recordFromBeat },
                                              { "seconds", Recorder::peakBlock / engine.getSampleRate() },
                                              { "data", juce::Base64::toBase64(fresh.data(), sizeof(float) * fresh.size()) } }));
            }

    // Keep a copy in case something goes wrong, at a quiet moment.
    if (unsaved && !playing && !rendering && pluginsLoading == 0 && now - lastEdit > 8000.0 && now - lastSessionSave > 30000.0)
        saveSession();
}

// ---------------------------------------------------------------------------------
// Plug-ins
// ---------------------------------------------------------------------------------
juce::var EngineController::getPluginsAsVar() const
{
    juce::Array<juce::var> list;
    for (const auto& d : library.getAll())
        list.add(object({ { "id", d.createIdentifierString() },
                          { "name", d.name },
                          { "maker", d.manufacturerName },
                          { "format", d.pluginFormatName },
                          { "category", d.category },
                          { "instrument", playsNotes(d) } }));
    return object({ { "list", list }, { "scanned", library.hasScanned() }, { "scanning", library.isScanning() } });
}

// Stereo in and out, everything else off where the format allows it.
bool EngineController::configure(juce::AudioPluginInstance& plugin, double rate, int blockSize)
{
    if (plugin.getPluginDescription().pluginFormatName == "LV2")
        plugin.enableAllBuses();      // LV2 wants a real buffer on every port
    else
    {
        plugin.disableNonMainBuses();
        auto layout = plugin.getBusesLayout();
        if (!layout.outputBuses.isEmpty())
            layout.outputBuses.getReference(0) = juce::AudioChannelSet::stereo();
        if (!layout.inputBuses.isEmpty())
            layout.inputBuses.getReference(0) = juce::AudioChannelSet::stereo();
        plugin.setBusesLayout(layout);   // if it can't, it keeps its own; runPlugin copes with mono
    }
    plugin.setRateAndBufferSizeDetails(rate, blockSize);
    plugin.prepareToPlay(rate, blockSize);
    return true;
}

void EngineController::createSlot(const juce::PluginDescription& description, const juce::var& saved,
                                  std::function<void(SlotPtr, juce::String)> done)
{
    ++pluginsLoading;
    emit("transport", getTransportAsVar());
    juce::WeakReference<EngineController> self(this);
    formatManager.createPluginInstanceAsync(description, engine.getSampleRate(), engine.getBlockSize(),
        [self, description, saved, done](std::unique_ptr<juce::AudioPluginInstance> plugin, const juce::String& error)
        {
            auto* controller = self.get();
            if (controller == nullptr)
                return;
            --controller->pluginsLoading;
            controller->emit("transport", controller->getTransportAsVar());
            if (plugin == nullptr)
            {
                done(nullptr, error.isNotEmpty() ? error : juce::String("it wouldn't open"));
                return;
            }
            configure(*plugin, controller->engine.getSampleRate(), controller->engine.getBlockSize());
            if (saved.isObject())
            {
                juce::MemoryOutputStream state;
                if (juce::Base64::convertFromBase64(state, saved["state"].toString()) && state.getDataSize() > 0)
                    plugin->setStateInformation(state.getData(), static_cast<int>(state.getDataSize()));
            }
            auto slot = std::make_shared<PluginSlot>();
            slot->id = controller->nextSlot++;
            slot->description = description;   // the one that opened it, so a saved song can open it again
            slot->bypass = saved.isObject() && flag(saved, "bypass");
            slot->plugin = std::move(plugin);
            done(slot, {});
        });
}

// Builds the new chain beside the old one and swaps it in, so audio never waits.
void EngineController::changeRack(int trackId, const std::function<void(Rack&)>& change)
{
    auto track = engine.findTrack(trackId);
    if (track == nullptr)
        return;
    auto rack = std::make_shared<Rack>();
    if (track->rack != nullptr)
    {
        rack->instrument = track->rack->instrument;
        rack->builtIn = track->rack->builtIn;
        rack->inserts = track->rack->inserts;
    }
    change(*rack);
    engine.prepareRack(*rack);
    engine.setRack(track, rack->instrument == nullptr && rack->builtIn == nullptr && rack->inserts.empty() ? nullptr : rack);
    rackChanged();
    markEdited(true);
}

void EngineController::rackChanged() { emit("racks", getRacksAsVar()); }

void EngineController::addPlugin(int trackId, const juce::String& identifier)
{
    const auto description = library.find(identifier);
    if (description == nullptr || engine.findTrack(trackId) == nullptr)
        return;
    if (engine.isOffline())
    {
        log("warn", "Wait for the render to finish, then add the plug-in.");
        return;
    }
    log("info", "Opening " + description->name + "...");

    juce::WeakReference<EngineController> self(this);
    createSlot(*description, {}, [self, trackId, d = *description](SlotPtr slot, const juce::String& error)
    {
        auto* controller = self.get();
        if (slot == nullptr)
        {
            controller->log("error", "Couldn't open " + d.name + ": " + error);
            return;
        }
        const auto instrument = playsNotes(d) || playsNotes(slot->description);
        controller->changeRack(trackId, [&](Rack& rack)
        {
            if (!instrument)
            {
                rack.inserts.push_back(slot);
                return;
            }
            if (rack.instrument != nullptr)
                controller->windows.erase(rack.instrument->id);
            rack.instrument = slot;
            rack.builtIn = nullptr;
        });
        controller->log("info", "Added " + slot->description.name);
        controller->openPlugin(trackId, slot->id);
    });
}

void EngineController::removePlugin(int trackId, int slotId)
{
    if (engine.isOffline())
        return;
    windows.erase(slotId);
    auto track = engine.findTrack(trackId);
    changeRack(trackId, [&](Rack& rack)
    {
        if (rack.instrument != nullptr && rack.instrument->id == slotId)
        {
            rack.instrument = nullptr;
            rack.builtIn = makeBuiltIn(track->builtInSound, track->chopper);
        }
        rack.inserts.erase(std::remove_if(rack.inserts.begin(), rack.inserts.end(), [slotId](const auto& s) { return s->id == slotId; }),
                           rack.inserts.end());
    });
}

void EngineController::movePlugin(int trackId, int slotId, int newIndex)
{
    if (engine.isOffline())
        return;
    changeRack(trackId, [&](Rack& rack)
    {
        auto& list = rack.inserts;
        const auto it = std::find_if(list.begin(), list.end(), [slotId](const auto& s) { return s->id == slotId; });
        if (it == list.end())
            return;
        auto slot = *it;
        list.erase(it);
        list.insert(list.begin() + juce::jlimit(0, static_cast<int>(list.size()), newIndex), slot);
    });
}

void EngineController::bypassPlugin(int trackId, int slotId, bool bypass)
{
    auto track = engine.findTrack(trackId);
    if (track == nullptr || track->rack == nullptr)
        return;
    if (track->rack->instrument != nullptr && track->rack->instrument->id == slotId)
        track->rack->instrument->bypass = bypass;
    for (const auto& slot : track->rack->inserts)
        if (slot->id == slotId)
            slot->bypass = bypass;
    rackChanged();
    markEdited(true);
}

void EngineController::openPlugin(int trackId, int slotId)
{
    if (const auto open = windows.find(slotId); open != windows.end())
    {
        open->second->toFront(true);
        return;
    }
    auto track = engine.findTrack(trackId);
    if (track == nullptr || track->rack == nullptr)
        return;
    SlotPtr slot = track->rack->instrument != nullptr && track->rack->instrument->id == slotId ? track->rack->instrument : nullptr;
    for (const auto& s : track->rack->inserts)
        if (s->id == slotId)
            slot = s;
    if (slot == nullptr)
        return;

    juce::WeakReference<EngineController> self(this);
    windows[slotId] = std::make_unique<PluginWindow>(slot, slot->description.name + " - " + track->name,
        [self, slotId] { if (auto* controller = self.get()) { controller->windows.erase(slotId); controller->markEdited(true); } },
        [self] { if (auto* controller = self.get()) controller->togglePlay(); });
}

juce::var EngineController::rackAsVar(const Track& track, bool withState) const
{
    auto describeSlot = [withState](const SlotPtr& slot)
    {
        auto item = object({ { "id", slot->id },
                             { "name", slot->description.name },
                             { "format", slot->description.pluginFormatName },
                             { "bypass", slot->bypass.load() },
                             { "latency", slot->plugin->getLatencySamples() } });
        if (withState)
        {
            juce::MemoryBlock state;
            slot->plugin->getStateInformation(state);
            item.getDynamicObject()->setProperty("state", juce::Base64::toBase64(state.getData(), state.getSize()));
            if (const auto xml = slot->description.createXml())
                item.getDynamicObject()->setProperty("xml", xml->toString(juce::XmlElement::TextFormat().singleLine()));
        }
        return item;
    };

    juce::Array<juce::var> inserts;
    if (track.rack != nullptr)
        for (const auto& slot : track.rack->inserts)
            inserts.add(describeSlot(slot));
    auto rack = object({ { "inserts", inserts } });
    if (track.rack != nullptr && track.rack->instrument != nullptr)
        rack.getDynamicObject()->setProperty("instrument", describeSlot(track.rack->instrument));
    if (const auto lost = missing.find(track.id); lost != missing.end() && !lost->second.isEmpty())
        rack.getDynamicObject()->setProperty("missing", lost->second);
    return rack;
}

juce::var EngineController::getRacksAsVar() const
{
    auto racks = object({ { "0", rackAsVar(*engine.getMaster(), false) } });
    for (const auto& track : engine.getTracks())
        racks.getDynamicObject()->setProperty(juce::String(track->id), rackAsVar(*track, false));
    return racks;
}

// Opens a saved chain one plug-in at a time, in order. One that's not on this computer
// is remembered, so saving the song here doesn't lose it.
void EngineController::restoreRack(int trackId, juce::var saved)
{
    auto queue = std::make_shared<juce::Array<juce::var>>();
    if (saved["instrument"].isObject())
        queue->add(saved["instrument"]);
    queue->addArray(items(saved, "inserts"));
    queue->addArray(items(saved, "missing"));
    missing.erase(trackId);

    auto next = std::make_shared<std::function<void()>>();
    juce::WeakReference<EngineController> self(this);
    *next = [self, trackId, queue, next]
    {
        auto* controller = self.get();
        if (controller == nullptr || queue->isEmpty())
        {
            juce::MessageManager::callAsync([next] { *next = {}; });   // breaks the loop of references
            return;
        }
        const auto item = queue->removeAndReturn(0);
        juce::PluginDescription description;
        const auto xml = juce::parseXML(item["xml"].toString());
        if (xml == nullptr || !description.loadFromXml(*xml))
        {
            (*next)();
            return;
        }
        controller->createSlot(description, item, [self, trackId, item, description, next](SlotPtr slot, const juce::String& error)
        {
            auto* c = self.get();
            if (slot == nullptr)
            {
                c->missing[trackId].add(item);
                c->log("error", description.name + " couldn't be opened (" + error + "). Its settings stay in the song.");
                c->rackChanged();
            }
            else
            {
                c->changeRack(trackId, [&](Rack& rack)
                {
                    if (playsNotes(description) || playsNotes(slot->description))
                    {
                        rack.instrument = slot;
                        rack.builtIn = nullptr;
                    }
                    else
                        rack.inserts.push_back(slot);
                });
            }
            (*next)();
        });
    };
    (*next)();
}

// ---------------------------------------------------------------------------------
// Project files: one JSON file with the song, the plug-in settings, and where each
// sound lives on disk. Recordings stay in Music/Seeing Sounds/Recordings.
// ---------------------------------------------------------------------------------
juce::var EngineController::projectAsVar() const
{
    std::set<int> used;
    for (const auto& clip : items(song, "clips"))
        used.insert(whole(clip, "src"));
    for (const auto& track : items(song, "tracks"))
        used.insert(whole(track, "sound"));

    juce::Array<juce::var> sounds;
    for (const auto& [id, source] : sources)
        if (used.count(id) > 0)
            sounds.add(object({ { "id", id }, { "name", source->name }, { "file", source->file.getFullPathName() }, { "builtIn", source->builtIn } }));

    auto racks = object({ { "0", rackAsVar(*engine.getMaster(), true) } });
    for (const auto& track : engine.getTracks())
        if ((track->rack != nullptr && track->rack->hasPlugins()) || missing.count(track->id) > 0)
            racks.getDynamicObject()->setProperty(juce::String(track->id), rackAsVar(*track, true));

    return object({ { "app", "Seeing Sounds" }, { "version", 1 }, { "path", project.getFullPathName() },
                    { "song", song }, { "sources", sounds }, { "racks", racks } });
}

juce::String EngineController::writeProject(const juce::File& file) const
{
    // Demo sounds have no file behind them; save those next to the project.
    auto data = projectAsVar();
    for (const auto& item : items(data, "sources"))
        if (item["file"].toString().isEmpty() && item["builtIn"].toString().isEmpty())
        {
            const auto& source = sources.at(whole(item, "id"));
            const auto wav = dataFolder().getChildFile("Imported").getChildFile(
                juce::File::createLegalFileName(source->name) + " " + juce::String::toHexString(source->name.hashCode64() ^ source->original->getNumSamples()) + ".wav");
            if (!wav.existsAsFile())
                if (const auto error = AudioEngine::writeWav(*source->original, source->originalRate, wav, 32); error.isNotEmpty())
                    return error;
            item.getDynamicObject()->setProperty("file", wav.getFullPathName());
        }

    file.getParentDirectory().createDirectory();
    juce::TemporaryFile temp(file);
    if (!temp.getFile().replaceWithText(juce::JSON::toString(data)) || !temp.overwriteTargetFileWithTemporary())
        return "can't write to " + file.getFullPathName();
    return {};
}

void EngineController::save(bool askWhere)
{
    if (!song.isObject())
        return;
    if (!askWhere && project != juce::File())
    {
        const auto error = writeProject(project);
        unsaved = error.isNotEmpty();
        log(error.isEmpty() ? "info" : "error", error.isEmpty() ? "Saved " + project.getFileName() : "Couldn't save: " + error);
        emit("saved", project.getFileNameWithoutExtension());
        return;
    }

    const auto folder = juce::File::getSpecialLocation(juce::File::userMusicDirectory).getChildFile("Seeing Sounds");
    folder.createDirectory();
    chooser = std::make_unique<juce::FileChooser>("Save song", project != juce::File() ? project : folder.getChildFile("My song.seeingsounds"), "*.seeingsounds");
    juce::WeakReference<EngineController> self(this);
    chooser->launchAsync(juce::FileBrowserComponent::saveMode | juce::FileBrowserComponent::canSelectFiles
                             | juce::FileBrowserComponent::warnAboutOverwriting,
                         [self](const juce::FileChooser& fc)
                         {
                             auto* controller = self.get();
                             if (controller == nullptr || fc.getResult() == juce::File())
                                 return;
                             controller->project = fc.getResult().withFileExtension(".seeingsounds");
                             controller->save(false);
                         });
}

void EngineController::openWithChooser()
{
    const auto folder = juce::File::getSpecialLocation(juce::File::userMusicDirectory).getChildFile("Seeing Sounds");
    chooser = std::make_unique<juce::FileChooser>("Open song", folder, "*.seeingsounds");
    juce::WeakReference<EngineController> self(this);
    chooser->launchAsync(juce::FileBrowserComponent::openMode | juce::FileBrowserComponent::canSelectFiles,
                         [self](const juce::FileChooser& fc)
                         {
                             if (auto* controller = self.get(); controller != nullptr && fc.getResult().existsAsFile())
                                 controller->openProject(fc.getResult());
                         });
}

void EngineController::clearEverything()
{
    if (engine.isRecording())
        stopRecording();
    engine.stop();
    windows.clear();
    engine.clearTracks();
    engine.setRack(engine.getMaster(), nullptr);
    for (const auto& [which, stop] : splitting)
        if (stop != nullptr)
            *stop = true;
    splitting.clear();
    stemSets.clear();
    sampleInfo.clear();
    sources.clear();
    parkedRacks.clear();
    missing.clear();
    song = juce::var();
    cachedMix = nullptr;
    project = juce::File();
    ++edit;
}

void EngineController::newProject()
{
    if (engine.isOffline())
        return;
    keepForRecovery();
    clearEverything();
    unsaved = false;
    emit("project", object({ { "name", "" }, { "song", juce::var() }, { "sources", getSourcesAsVar() } }));
    rackChanged();
    emit("analysis", juce::var());
}

void EngineController::openProject(const juce::File& file) { loadProject(file, file, false); }

bool EngineController::loadProject(const juce::File& file, const juce::File& shownAs, bool session)
{
    if (engine.isOffline())
        return false;
    const auto data = juce::JSON::parse(file);
    if (data["app"].toString() != "Seeing Sounds" || !data["song"].isObject())
    {
        log("error", "That's not a Seeing Sounds song: " + file.getFileName());
        return false;
    }
    if (whole(data, "version") > 1)
        log("warn", "This song was made with a newer version, so some of it may be missing.");

    if (!session)
        keepForRecovery();
    clearEverything();
    project = shownAs;
    log("info", "Opening " + (session ? juce::String("your last session") : file.getFileName()) + "...");

    // Sounds load in the background; the song appears when they're all in.
    struct Load { int remaining = 0; juce::StringArray lost; };
    auto load = std::make_shared<Load>();
    juce::WeakReference<EngineController> self(this);
    auto finish = [self, data, load, session]
    {
        auto* controller = self.get();
        for (const auto& item : items(data, "sources"))
            controller->nextSource = juce::jmax(controller->nextSource, whole(item, "id") + 1);
        if (const auto* racks = data["racks"].getDynamicObject())
            for (const auto& rack : racks->getProperties())
                if (const auto id = rack.name.toString().getIntValue(); id != 0)
                    controller->parkedRacks[id] = rack.value;   // setSong opens these with their tracks
        for (const auto& name : load->lost)
            controller->log("error", "Can't find " + name + ". Put it back and open the song again.");
        controller->setSong(data["song"], true);
        if (const auto master = data["racks"]["0"]; master.isObject())
            controller->restoreRack(0, master);
        controller->emit("project", object({ { "name", controller->project.getFileNameWithoutExtension() },
                                             { "song", data["song"] }, { "sources", controller->getSourcesAsVar() } }));
        controller->unsaved = session;
        controller->log("info", "Opened " + (session ? juce::String("your last session") : controller->project.getFileName()));
        controller->emit("transport", controller->getTransportAsVar());
    };

    const auto rate = engine.getSampleRate();
    std::vector<juce::var> toLoad;
    for (const auto& item : items(data, "sources"))
    {
        const auto id = whole(item, "id");
        if (const auto builtIn = item["builtIn"].toString(); builtIn.isNotEmpty())
        {
            nextSource = id;
            getBuiltInSound(builtIn);
        }
        else
            toLoad.push_back(item);
    }
    load->remaining = static_cast<int>(toLoad.size());
    if (toLoad.empty())
    {
        finish();
        return true;
    }
    pendingLoads += load->remaining;
    for (const auto& item : toLoad)
    {
        const auto path = item["file"].toString();
        const auto audio = juce::File::isAbsolutePath(path) ? juce::File(path) : juce::File();
        loaders.addJob([self, load, finish, audio, rate, id = whole(item, "id"), name = item["name"].toString()]
        {
            juce::String error;
            auto track = AudioEngine::loadFile(audio, rate, error);
            juce::MessageManager::callAsync([self, load, finish, track, id, name]
            {
                auto* controller = self.get();
                if (controller == nullptr)
                    return;
                --controller->pendingLoads;
                if (track != nullptr)
                {
                    track->name = name;
                    controller->nextSource = id;
                    controller->addSource(track);
                }
                else
                    load->lost.add(name);
                if (--load->remaining == 0)
                    finish();
            });
        });
    }
    return true;
}

void EngineController::saveSession()
{
    lastSessionSave = juce::Time::getMillisecondCounterHiRes();
    if (!song.isObject() || engine.isOffline())
        return;
    if (const auto error = writeProject(sessionFile()); error.isNotEmpty())
        log("error", "Couldn't keep a backup of this session: " + error);
}

// The session file is about to be reused for another song: set this one aside, so
// File > Recover last session can still bring it back.
void EngineController::keepForRecovery()
{
    if (song.isObject())
        saveSession();
    if (sessionFile().existsAsFile())
        sessionFile().copyFileTo(recoveryFile());
}

bool EngineController::restoreSession(bool evenAfterCrash)
{
    // The marker goes when the restored session has run for a while. If it's still here,
    // opening that session brought the app down last time, so don't do it unasked.
    const auto file = evenAfterCrash && recoveryFile().existsAsFile() ? recoveryFile() : sessionFile();
    if (!file.existsAsFile())
        return false;
    if (restoreMarker().existsAsFile() && !evenAfterCrash)
    {
        keepForRecovery();
        log("warn", "Last time, the app closed while opening your session. It's safe: use File > Recover last session.");
        return false;
    }
    restoreMarker().replaceWithText("1");
    juce::WeakReference<EngineController> self(this);
    juce::Timer::callAfterDelay(15000, [self]
    {
        if (auto* controller = self.get())
            controller->restoreMarker().deleteFile();
    });
    const auto path = juce::JSON::parse(file)["path"].toString();
    return loadProject(file, juce::File::isAbsolutePath(path) ? juce::File(path) : juce::File(), true);
}

juce::Array<juce::PluginDescription> EngineController::listPluginsNow()
{
    juce::Array<juce::PluginDescription> plugins;
    juce::StringArray seen;

    for (auto* format : formatManager.getFormats())
    {
        // LV2 reports a bundle folder once per plug-in inside it, and one bundle can
        // hold dozens of plug-ins, so remove repeats before scanning.
        auto files = format->searchPathsForPlugins(format->getDefaultLocationsToSearch(), true);
        files.removeDuplicates(false);

        for (const auto& file : files)
        {
            juce::OwnedArray<juce::PluginDescription> found;
            format->findAllTypesForFile(found, file);

            for (auto* description : found)
            {
                const auto id = description->createIdentifierString();
                if (seen.contains(id))
                    continue;
                seen.add(id);
                plugins.add(*description);
            }
        }
    }

    std::sort(plugins.begin(), plugins.end(), [](const auto& a, const auto& b)
    {
        if (a.pluginFormatName != b.pluginFormatName)
            return a.pluginFormatName < b.pluginFormatName;
        return a.name.compareIgnoreCase(b.name) < 0;
    });
    return plugins;
}

juce::String EngineController::testLoad(const juce::PluginDescription& description, double sampleRate, int blockSize,
                                       double seconds)
{
    juce::String error;
    auto instance = formatManager.createPluginInstance(description, sampleRate, blockSize, error);

    if (instance == nullptr)
        return error.isNotEmpty() ? error : juce::String("unknown error");

    // Plug-ins with extra inputs (sidechains, a DJ fader's B deck) expose them as
    // optional buses. Turn every bus on so each audio port gets a real buffer.
    instance->enableAllBuses();
    instance->setRateAndBufferSizeDetails(sampleRate, blockSize);
    instance->prepareToPlay(sampleRate, blockSize);

    juce::AudioBuffer<float> buffer(juce::jmax(instance->getTotalNumInputChannels(),
                                               instance->getTotalNumOutputChannels(), 1),
                                    blockSize);
    juce::MidiBuffer midi;

    const auto blocks = juce::jmax(1, juce::roundToInt(seconds * sampleRate / blockSize));
    const auto blockMs = 1000.0 * blockSize / sampleRate;
    const auto start = juce::Time::getMillisecondCounterHiRes();

    for (auto i = 0; i < blocks; ++i)
    {
        buffer.clear();
        midi.clear();
        instance->processBlock(buffer, midi);

        // Pace like a real audio device so background loading gets real time to finish.
        const auto due = start + (i + 1) * blockMs;
        const auto now = juce::Time::getMillisecondCounterHiRes();
        if (due > now)
            juce::Thread::sleep(juce::roundToInt(due - now));
    }

    instance->releaseResources();
    return {};
}
}
