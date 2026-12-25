#include <JuceHeader.h>
#include "engine/EngineController.h"
#include "engine/Analysis.h"
#include "engine/Demo.h"
#include "SeeingSoundsUi.h"

#include <cmath>
#include <cstring>
#include <limits>
#include <iostream>
#include <map>
#include <optional>
#include <vector>

namespace
{
using Browser = juce::WebBrowserComponent;

juce::String mimeTypeFor(const juce::String& extension)
{
    const auto ext = extension.toLowerCase();
    if (ext == ".html" || ext == ".htm") return "text/html; charset=utf-8";
    if (ext == ".js") return "text/javascript; charset=utf-8";
    if (ext == ".css") return "text/css; charset=utf-8";
    if (ext == ".woff2") return "font/woff2";
    if (ext == ".svg") return "image/svg+xml";
    if (ext == ".png") return "image/png";
    if (ext == ".jpg" || ext == ".jpeg") return "image/jpeg";
    if (ext == ".json") return "application/json";
    return "application/octet-stream";
}

// The project's ui/ folder exists only on the computer that built the app.
// SEEING_SOUNDS_UI=built uses the built-in copy anyway (to test what others get).
juce::File& selfTestFile()
{
    static juce::File file;
    return file;
}

bool uiFromDisk()
{
    static const auto disk = juce::SystemStats::getEnvironmentVariable("SEEING_SOUNDS_UI", {}) != "built"
                          && juce::File{ SEEING_SOUNDS_UI_DIR }.getChildFile("index.html").existsAsFile();
    return disk;
}

std::optional<Browser::Resource> provideUiResource(const juce::String& requestedUrl)
{
    // Drop any ?query or #fragment (live reload adds ?_ss=... to bust the CSS cache).
    auto relativePath = requestedUrl.upToFirstOccurrenceOf("?", false, false)
                                    .upToFirstOccurrenceOf("#", false, false)
                                    .replaceCharacter('\\', '/')
                                    .trimCharactersAtStart("/");
    if (relativePath.isEmpty())
        relativePath = "index.html";

    // Reject traversal and absolute paths: the WebView can only read from ui/.
    if (relativePath.contains("..") || relativePath.containsChar(':') || relativePath.startsWith("/"))
        return std::nullopt;

    juce::MemoryBlock memory;
    if (uiFromDisk())
    {
        // On the computer it was built on: read the project's ui/ folder, so edits show live.
        const juce::File uiRoot{ SEEING_SOUNDS_UI_DIR };
        const auto file = uiRoot.getChildFile(relativePath);
        const auto rootPrefix = uiRoot.getFullPathName() + juce::File::getSeparatorString();
        if (!file.getFullPathName().startsWith(rootPrefix) || !file.existsAsFile() || !file.loadFileAsData(memory))
            return std::nullopt;
    }
    else
    {
        // Anywhere else: the copy built into the app.
        auto found = false;
        for (auto i = 0; i < SeeingSoundsUi::namedResourceListSize && !found; ++i)
            if (relativePath.fromLastOccurrenceOf("/", false, false) == SeeingSoundsUi::originalFilenames[i])
            {
                auto size = 0;
                if (const auto* data = SeeingSoundsUi::getNamedResource(SeeingSoundsUi::namedResourceList[i], size))
                {
                    memory.append(data, static_cast<size_t>(size));
                    found = true;
                }
            }
        if (!found)
            return std::nullopt;
    }

    const auto mimeType = mimeTypeFor("." + relativePath.fromLastOccurrenceOf(".", false, false));

    // WebKitGTK (Linux) ignores the charset in our Content-Type and falls back to
    // Latin-1, which garbles characters like the minus sign. A UTF-8 byte order mark
    // wins over every other encoding hint, so add one to text files that lack it.
    constexpr unsigned char utf8Bom[] = { 0xEF, 0xBB, 0xBF };
    const auto* data = static_cast<const unsigned char*>(memory.getData());
    const auto hasBom = memory.getSize() >= 3 && std::memcmp(data, utf8Bom, 3) == 0;
    const auto addBom = mimeType.startsWith("text/") && !hasBom;

    std::vector<std::byte> bytes((addBom ? 3 : 0) + memory.getSize());
    if (addBom)
        std::memcpy(bytes.data(), utf8Bom, 3);
    if (memory.getSize() > 0)
        std::memcpy(bytes.data() + (addBom ? 3 : 0), memory.getData(), memory.getSize());

    return Browser::Resource{ std::move(bytes), mimeType };
}

juce::Array<juce::File> filesFrom(const juce::var& list)
{
    juce::Array<juce::File> files;
    if (auto* array = list.getArray())
        for (const auto& path : *array)
            if (juce::File::isAbsolutePath(path.toString()))
                files.add(juce::File(path.toString()));
    return files;
}

// Everything the page can ask the native engine. In JS:
//   const call = (name, ...args) => window.__JUCE__.backend... getNativeFunction(name)(...args)
// Names mirror ui/engine.js, so the page can switch engines without changing app.js.
Browser::Options makeBrowserOptions(seeing_sounds::EngineController& controller)
{
    using Args = const juce::Array<juce::var>&;
    using Complete = Browser::NativeFunctionCompletion;
    auto& engine = controller.getEngine();

    auto arg = [](Args args, int index) { return index < args.size() ? args[index] : juce::var(); };

    return Browser::Options{}
       #if JUCE_WINDOWS
        // Edge's engine (WebView2), which is part of Windows 10 and 11. Its cache goes in
        // AppData, since the app's own folder may not be writable.
        .withBackend(Browser::Options::Backend::webview2)
        .withWinWebView2Options(Browser::Options::WinWebView2{}
                                    .withUserDataFolder(seeing_sounds::EngineController::dataFolder().getChildFile("WebView2"))
                                    .withStatusBarDisabled())
       #endif
        .withNativeIntegrationEnabled()
        // Self test (--self-test <report file>): the page runs a short check, sends the
        // result here, and the app writes it and quits.
        .withNativeFunction("selfTest", [](Args, Complete complete) { complete(selfTestFile().getFullPathName()); })
        .withNativeFunction("selfTestDone", [arg](Args args, Complete complete)
        {
            const auto report = arg(args, 0);
            selfTestFile().replaceWithText(juce::JSON::toString(report));
            std::cout << juce::JSON::toString(report) << std::endl;
            complete(true);
            juce::JUCEApplicationBase::getInstance()->setApplicationReturnValue(static_cast<bool>(report["ok"]) ? 0 : 1);
            juce::MessageManager::callAsync([] { juce::JUCEApplicationBase::quit(); });
        })
        .withNativeFunction("getNativeStatus", [&controller](Args, Complete complete) { complete(controller.getStatus()); })
        // ---- transport ----
        .withNativeFunction("engineState", [&controller](Args, Complete complete) { complete(controller.getStateAsVar()); })
        .withNativeFunction("enginePlay", [&controller, &engine](Args, Complete complete)
        {
            if (!engine.isOffline())
                engine.play();
            complete(controller.getTransportAsVar());
        })
        .withNativeFunction("enginePause", [&controller](Args, Complete complete)
        {
            controller.pause();   // also ends a recording
            complete(controller.getTransportAsVar());
        })
        .withNativeFunction("engineStop", [&controller, &engine](Args, Complete complete)
        {
            controller.pause();
            engine.stop();
            complete(controller.getTransportAsVar());
        })
        // engineSeek(seconds)
        .withNativeFunction("engineSeek", [&controller, &engine, arg](Args args, Complete complete)
        {
            engine.seekSeconds(static_cast<double>(arg(args, 0)));
            complete(controller.getTransportAsVar());
        })
        // ---- the song and the mixer ----
        // engineSetSong(song, heard): the whole arrangement, after every edit (docs/SONG.md)
        .withNativeFunction("engineSetSong", [&controller, arg](Args args, Complete complete)
        {
            controller.setSong(arg(args, 0), static_cast<bool>(arg(args, 1)));
            complete(true);
        })
        // engineSetTrack(id, { db, pan, mute, solo, mon }): for moves in progress
        .withNativeFunction("engineSetTrack", [&controller, arg](Args args, Complete complete)
        {
            complete(controller.setTrack(static_cast<int>(arg(args, 0)), arg(args, 1)));
        })
        // engineSetMaster(db)
        .withNativeFunction("engineSetMaster", [&controller, &engine, arg](Args args, Complete complete)
        {
            controller.setMasterDb(static_cast<float>(arg(args, 0)));
            complete(engine.getMasterDb());
        })
        .withNativeFunction("engineLoadDemo", [&controller](Args, Complete complete) { controller.loadDemo(); complete(true); })
        .withNativeFunction("engineBuiltIn", [&controller, arg](Args args, Complete complete)
        {
            complete(controller.getBuiltInSound(arg(args, 0).toString()));
        })
        .withNativeFunction("engineMeasure", [&controller](Args, Complete complete) { controller.measure(); complete(true); })
        // ---- recording and playing live ----
        // engineRecord(beat, countInBars) resolves with "" once it's rolling, or why it can't
        .withNativeFunction("engineRecord", [&controller, arg](Args args, Complete complete)
        {
            controller.record(static_cast<double>(arg(args, 0)), static_cast<int>(arg(args, 1)),
                              [complete](const juce::String& error) { complete(error); });
        })
        .withNativeFunction("engineOpenInputs", [&controller](Args, Complete complete)
        {
            controller.openInputs([complete](const juce::String& error) { complete(error); });
        })
        .withNativeFunction("engineRecordOffset", [&controller, arg](Args args, Complete complete)
        {
            controller.setRecordingOffsetMs(static_cast<double>(arg(args, 0)));
            complete(true);
        })
        // engineNote(trackId, pitch, velocity): velocity 0 lets go
        .withNativeFunction("engineNote", [&controller, arg](Args args, Complete complete)
        {
            controller.playNote(static_cast<int>(arg(args, 0)), static_cast<int>(arg(args, 1)), static_cast<float>(arg(args, 2)));
            complete(true);
        })
        // ---- plug-ins (track 0 is the master) ----
        .withNativeFunction("listPlugins", [&controller](Args, Complete complete) { complete(controller.getPluginsAsVar()); })
        .withNativeFunction("pluginScan", [&controller, arg](Args args, Complete complete)
        {
            controller.getLibrary().scan(static_cast<bool>(arg(args, 0)));
            complete(true);
        })
        .withNativeFunction("pluginAdd", [&controller, arg](Args args, Complete complete)
        {
            controller.addPlugin(static_cast<int>(arg(args, 0)), arg(args, 1).toString());
            complete(true);
        })
        .withNativeFunction("pluginRemove", [&controller, arg](Args args, Complete complete)
        {
            controller.removePlugin(static_cast<int>(arg(args, 0)), static_cast<int>(arg(args, 1)));
            complete(true);
        })
        .withNativeFunction("pluginMove", [&controller, arg](Args args, Complete complete)
        {
            controller.movePlugin(static_cast<int>(arg(args, 0)), static_cast<int>(arg(args, 1)), static_cast<int>(arg(args, 2)));
            complete(true);
        })
        .withNativeFunction("pluginBypass", [&controller, arg](Args args, Complete complete)
        {
            controller.bypassPlugin(static_cast<int>(arg(args, 0)), static_cast<int>(arg(args, 1)), static_cast<bool>(arg(args, 2)));
            complete(true);
        })
        .withNativeFunction("pluginOpen", [&controller, arg](Args args, Complete complete)
        {
            controller.openPlugin(static_cast<int>(arg(args, 0)), static_cast<int>(arg(args, 1)));
            complete(true);
        })
        // ---- project files: new, open, save, saveAs, restore, recover ----
        .withNativeFunction("engineProject", [&controller, arg](Args args, Complete complete)
        {
            const auto what = arg(args, 0).toString();
            auto result = juce::var(true);
            if (what == "new") controller.newProject();
            else if (what == "open")
            {
                if (const auto path = arg(args, 1).toString(); juce::File::isAbsolutePath(path))
                    controller.openProject(juce::File(path));
                else
                    controller.openWithChooser();
            }
            else if (what == "save") controller.save(false);
            else if (what == "saveAs") controller.save(true);
            else if (what == "restore") result = controller.restoreSession(false);
            else if (what == "recover") result = controller.restoreSession(true);
            complete(result);
        })
        // Dropped files, as bytes: id = engineUploadBegin(name); engineUploadAppend(id, base64)...;
        // engineUploadFinish(id, purpose) resolves with how many sounds were added (0 or 1).
        .withNativeFunction("engineUploadBegin", [&controller, arg](Args args, Complete complete)
        {
            complete(controller.beginUpload(arg(args, 0).toString()));
        })
        .withNativeFunction("engineUploadAppend", [&controller, arg](Args args, Complete complete)
        {
            complete(controller.appendUpload(static_cast<int>(arg(args, 0)), arg(args, 1).toString()));
        })
        .withNativeFunction("engineUploadFinish", [&controller, arg](Args args, Complete complete)
        {
            controller.finishUpload(static_cast<int>(arg(args, 0)), arg(args, 1).toString(), [complete](int added) { complete(added); });
        })
        // engineScope(since, max) -> { total, count, data }: output samples since the last call
        .withNativeFunction("engineScope", [&controller, arg](Args args, Complete complete)
        {
            complete(controller.readScope(static_cast<juce::int64>(static_cast<double>(arg(args, 0))),
                                          args.size() > 1 ? static_cast<int>(arg(args, 1)) : 8192));
        })
        // engineMixBegin() -> { frames, sampleRate, channels }; engineMixChunk(start, count) -> base64 int16
        .withNativeFunction("engineMixBegin", [&controller](Args, Complete complete) 
        {
            controller.mixBegin([complete](const juce::var& info) { complete(info); });
        })
        .withNativeFunction("engineMixChunk", [&controller, arg](Args args, Complete complete)
        {
            complete(controller.mixChunk(static_cast<int>(arg(args, 0)), static_cast<int>(arg(args, 1))));
        })
        // enginePeaks(id, block) -> waveform overview
        .withNativeFunction("enginePeaks", [&controller, arg](Args args, Complete complete)
        {
            complete(controller.getPeaks(static_cast<int>(arg(args, 0)), args.size() > 1 ? static_cast<int>(arg(args, 1)) : 128));
        })
        // engineAddFiles(["/full/path.wav", ...], purpose) resolves with how many were added
        .withNativeFunction("engineAddFiles", [&controller, arg](Args args, Complete complete)
        {
            controller.addFiles(filesFrom(arg(args, 0)), arg(args, 1).toString(), [complete](int added) { complete(added); });
        })
        .withNativeFunction("engineImport", [&controller, arg](Args args, Complete complete)
        {
            controller.importWithChooser(arg(args, 0).toString());
            complete(true);
        })
        // engineExport() asks where; engineExport("/full/path.wav") writes there
        .withNativeFunction("engineExport", [&controller, arg](Args args, Complete complete)
        {
            const auto path = arg(args, 0).toString();
            if (juce::File::isAbsolutePath(path))
                controller.exportTo(juce::File(path), [complete](const juce::String& error) { complete(error); });
            else
            {
                controller.exportWithChooser();
                complete(juce::String());
            }
        })
        // ---- the sound browser ----
        .withNativeFunction("soundLibrary", [&controller](Args, Complete complete) { complete(controller.getSoundLibrary()); })
        .withNativeFunction("soundFolderAdd", [&controller](Args, Complete complete) { controller.addSoundFolderWithChooser(); complete(true); })
        .withNativeFunction("soundFolderRemove", [&controller, arg](Args args, Complete complete)
        {
            if (const auto path = arg(args, 0).toString(); juce::File::isAbsolutePath(path))
                controller.removeSoundFolder(juce::File(path));
            complete(true);
        })
        // soundList("/added/folder") -> { path, files: ["Drums/kick.wav", ...], more }
        .withNativeFunction("soundList", [&controller, arg](Args args, Complete complete)
        {
            const auto path = arg(args, 0).toString();
            if (juce::File::isAbsolutePath(path))
                controller.listSounds(juce::File(path), [complete](const juce::var& list) { complete(list); });
            else
                complete(juce::var());
        })
        // soundPreview(kit id or "/full/path.wav") -> { seconds, peaks } or { error }; "" stops it
        .withNativeFunction("soundPreview", [&controller, arg](Args args, Complete complete)
        {
            controller.previewSound(arg(args, 0).toString(), [complete](const juce::var& result) { complete(result); });
        })
        // ---- the Chopper ----
        // chopInfo(source) -> { bpm, beat, bpmConfidence, key, keyConfidence, hits: [[seconds, strength], ...] }
        .withNativeFunction("chopInfo", [&controller, arg](Args args, Complete complete)
        {
            controller.chopInfo(static_cast<int>(arg(args, 0)), [complete](const juce::var& info) { complete(info); });
        })
        // chopPicks(source, { count, round, keep }) -> [seconds, ...]
        .withNativeFunction("chopPicks", [&controller, arg](Args args, Complete complete)
        {
            complete(controller.chopPicks(static_cast<int>(arg(args, 0)), arg(args, 1)));
        })
        // chopStems(source, "quick" | "ai" | "cancel"); progress arrives as "stems" events
        .withNativeFunction("chopStems", [&controller, arg](Args args, Complete complete)
        {
            const auto how = arg(args, 1).toString();
            if (how == "cancel")
                controller.cancelStems(static_cast<int>(arg(args, 0)));
            else
                controller.splitStems(static_cast<int>(arg(args, 0)), how);
            complete(true);
        })
        .withNativeFunction("chopStemsToTracks", [&controller, arg](Args args, Complete complete)
        {
            controller.stemsToTracks(static_cast<int>(arg(args, 0)), static_cast<bool>(arg(args, 1)));
            complete(true);
        })
        // chopNow(track) -> { pad, seconds, ai }: polled while the Chopper is on screen
        .withNativeFunction("chopNow", [&controller, arg](Args args, Complete complete)
        {
            complete(controller.getChopperStatus(static_cast<int>(arg(args, 0))));
        })
        // ---- meters and scope ----
        .withNativeFunction("engineMeters", [&controller](Args, Complete complete) { complete(controller.getMetersAsVar()); })
        // engineReadSamples(channel, count) -> the last `count` output samples (max 16384)
        .withNativeFunction("engineReadSamples", [&engine, arg](Args args, Complete complete)
        {
            const auto count = juce::jlimit(1, 16384, static_cast<int>(arg(args, 1)));
            std::vector<float> samples(static_cast<size_t>(count));
            engine.readSamples(static_cast<int>(arg(args, 0)), samples.data(), count);
            juce::Array<juce::var> list;
            list.ensureStorageAllocated(count);
            for (auto value : samples)
                list.add(value);
            complete(list);
        })
        // ---- sound card ----
        .withNativeFunction("engineAudioSettings", [&controller](Args, Complete complete)
        {
            controller.showAudioSettings();
            complete(true);
        })
        .withResourceProvider(provideUiResource);
}

// Live reload for the JUCE window: watches ui/ and refreshes the page when a file is
// saved (nano, vim, anything). CSS-only saves swap the stylesheets without a reload,
// so Infinity and the piano roll keep their state. Set SEEING_SOUNDS_LIVE=0 to turn off.
class UiWatcher final : private juce::Timer
{
public:
    UiWatcher(juce::File rootIn, std::function<void(bool cssOnly)> onChangeIn)
        : root(std::move(rootIn)), onChange(std::move(onChangeIn)), snapshot(scan())
    {
        startTimer(400);
    }

private:
    static bool ignored(const juce::String& name)
    {
        // Editor temp files; vim also writes a probe file called 4913.
        return name.endsWith("~") || name.endsWith(".swp") || name.endsWith(".swo")
            || name.endsWith(".swx") || name.endsWith(".tmp") || name == "4913";
    }

    std::map<juce::String, juce::int64> scan() const
    {
        std::map<juce::String, juce::int64> found;
        for (const auto& entry : juce::RangedDirectoryIterator(root, true, "*",
                                                               juce::File::findFiles | juce::File::ignoreHiddenFiles))
        {
            const auto file = entry.getFile();
            if (!ignored(file.getFileName()))
                found[file.getFullPathName()] = entry.getModificationTime().toMilliseconds();
        }
        return found;
    }

    void timerCallback() override
    {
        auto now = scan();
        if (now == snapshot)
            return;

        auto cssOnly = true;
        auto check = [&](const juce::String& path)
        {
            if (!path.endsWithIgnoreCase(".css"))
                cssOnly = false;
        };
        for (const auto& [path, time] : now)
            if (auto it = snapshot.find(path); it == snapshot.end() || it->second != time)
                check(path);
        for (const auto& [path, time] : snapshot)
            if (now.find(path) == now.end())
                check(path);

        snapshot = std::move(now);
        onChange(cssOnly);
    }

    juce::File root;
    std::function<void(bool)> onChange;
    std::map<juce::String, juce::int64> snapshot;
};

constexpr auto swapStylesheets =
    "document.querySelectorAll('link[rel=stylesheet]').forEach(function(l){"
    "var u=new URL(l.href);u.searchParams.set('_ss',Date.now());l.href=u.href;});";

bool liveReloadEnabled()
{
    return uiFromDisk() && juce::SystemStats::getEnvironmentVariable("SEEING_SOUNDS_LIVE", "1") != "0";
}

// ---------------------------------------------------------------------------------
// Terminal mode
//
//   "Seeing Sounds" --list-plugins [--load] [--only <text>] [--seconds <s>]
//
// Lists every plug-in the engine can see. --load also creates each one and runs it on
// silence (default 0.25 s of real time). Each load happens in its own child process,
// so a plug-in that crashes is reported as CRASHED instead of taking the app down.
// --only keeps plug-ins whose name contains <text>. Exit code 1 if any failed.
// ---------------------------------------------------------------------------------
constexpr auto resultTag = "SS_RESULT ";

juce::StringArray tokenise(const juce::String& commandLine)
{
    auto args = juce::StringArray::fromTokens(commandLine, true);
    args.trim();
    for (auto& arg : args)
        arg = arg.unquoted();
    return args;
}

juce::String valueAfter(const juce::StringArray& args, const juce::String& flag)
{
    const auto index = args.indexOf(flag);
    return index >= 0 && index + 1 < args.size() ? args[index + 1] : juce::String();
}

double secondsFrom(const juce::StringArray& args)
{
    const auto text = valueAfter(args, "--seconds");
    return text.isNotEmpty() ? text.getDoubleValue() : 0.25;
}

// Child side: --test-one <description.xml> --seconds <s>
int runTestOne(const juce::StringArray& args)
{
    juce::PluginDescription description;
    const auto xml = juce::XmlDocument::parse(juce::File{ valueAfter(args, "--test-one") });

    if (xml == nullptr || !description.loadFromXml(*xml))
    {
        std::cout << resultTag << "failed: could not read the plug-in description" << std::endl;
        return 1;
    }

    seeing_sounds::EngineController engine;
    const auto error = engine.testLoad(description, 48000.0, 128, secondsFrom(args));
    std::cout << resultTag << (error.isEmpty() ? juce::String("ok") : "failed: " + error) << std::endl;
    return error.isEmpty() ? 0 : 1;
}

// Parent side: runs one plug-in in a child process and describes what happened.
juce::String testInChildProcess(const juce::PluginDescription& plugin, double seconds, bool& passed)
{
    passed = false;
    juce::TemporaryFile temp(".xml");
    if (auto xml = plugin.createXml(); xml == nullptr || !xml->writeTo(temp.getFile()))
        return "FAILED: could not write a temporary file";

    const auto self = juce::File::getSpecialLocation(juce::File::currentExecutableFile);
    juce::ChildProcess child;
    if (!child.start(juce::StringArray{ self.getFullPathName(), "--test-one", temp.getFile().getFullPathName(),
                                        "--seconds", juce::String(seconds) },
                     juce::ChildProcess::wantStdOut))
        return "FAILED: could not start a test process";

    const auto timeoutMs = 15000 + juce::roundToInt(seconds * 1000.0);
    if (!child.waitForProcessToFinish(timeoutMs))
    {
        child.kill();
        return "HUNG (stopped after " + juce::String(timeoutMs / 1000) + " s)";
    }

    const auto output = child.readAllProcessOutput();
    const auto resultLine = output.fromLastOccurrenceOf(resultTag, false, false).upToFirstOccurrenceOf("\n", false, false);

    if (!output.contains(resultTag))
        return "CRASHED";
    if (resultLine == "ok")
    {
        passed = true;
        return "ok";
    }
    return "FAILED: " + resultLine.fromFirstOccurrenceOf("failed: ", false, false);
}

int runPluginReport(const juce::StringArray& args)
{
    const auto load = args.contains("--load");
    const auto only = valueAfter(args, "--only");
    const auto seconds = secondsFrom(args);

    seeing_sounds::EngineController engine;
    auto shown = 0;
    auto failures = 0;

    for (const auto& plugin : engine.listPluginsNow())
    {
        if (only.isNotEmpty() && !plugin.name.containsIgnoreCase(only))
            continue;
        ++shown;

        auto line = "[" + plugin.pluginFormatName + "] " + plugin.name;
        if (plugin.manufacturerName.isNotEmpty())
            line << "  (" << plugin.manufacturerName << ")";
        if (plugin.isInstrument)
            line << "  instrument";

        if (load)
        {
            auto passed = false;
            line << "  " << testInChildProcess(plugin, seconds, passed);
            if (!passed)
                ++failures;
        }

        std::cout << line << std::endl;
    }

    std::cout << shown << " plug-ins";
    if (load)
        std::cout << ", " << (shown - failures) << " loaded, " << failures << " failed";
    std::cout << std::endl;
    return failures == 0 ? 0 : 1;
}

// ---------------------------------------------------------------------------------
//   "Seeing Sounds" --render <audio files...> --out <mix.wav>
//   "Seeing Sounds" --play <audio files...> [--seconds <s>]
//
// --render mixes the files (all at 0 dB, centred, from the start) into a 24-bit WAV at
// 48 kHz without touching the sound card. --play opens the sound card the app would use
// and plays them, printing the device and its latency. Both exit 1 on any error.
// ---------------------------------------------------------------------------------
juce::Array<juce::File> fileArgs(const juce::StringArray& args, const juce::String& command)
{
    juce::Array<juce::File> files;
    for (auto i = args.indexOf(command) + 1; i < args.size(); ++i)
    {
        if (args[i].startsWith("--"))
            break;
        files.add(juce::File::getCurrentWorkingDirectory().getChildFile(args[i]));
    }
    return files;
}

bool loadAll(seeing_sounds::AudioEngine& engine, const juce::Array<juce::File>& files)
{
    for (const auto& file : files)
    {
        juce::String error;
        auto track = seeing_sounds::AudioEngine::loadFile(file, engine.getSampleRate(), error);
        if (track == nullptr)
        {
            std::cerr << "error: " << error << std::endl;
            return false;
        }
        std::cout << "  " << file.getFileName() << ": " << track->original->getNumChannels() << " ch, "
                  << track->originalRate << " Hz, " << juce::String(track->audio->getNumSamples() / engine.getSampleRate(), 2)
                  << " s" << std::endl;
        engine.addTrack(track);
    }
    return true;
}

// Loads the files after `command`, or the built-in demo session with --demo.
bool loadSong(seeing_sounds::AudioEngine& engine, const juce::StringArray& args, const juce::String& command)
{
    if (args.contains("--demo"))
    {
        for (auto& track : seeing_sounds::makeDemoTracks(engine.getSampleRate()))
            engine.addTrack(track);
        return true;
    }

    const auto files = fileArgs(args, command);
    if (files.isEmpty())
    {
        std::cerr << "error: no audio files given" << std::endl;
        return false;
    }
    return loadAll(engine, files);
}

int runRender(const juce::StringArray& args)
{
    const auto out = valueAfter(args, "--out");
    if (out.isEmpty())
    {
        std::cerr << "usage: --render <audio files...> --out <mix.wav>   (or --render --demo --out <mix.wav>)" << std::endl;
        return 2;
    }

    seeing_sounds::AudioEngine engine;
    engine.prepare(48000.0, 512);
    if (!loadSong(engine, args, "--render"))
        return 1;

    const auto target = juce::File::getCurrentWorkingDirectory().getChildFile(out);
    const auto error = engine.exportWav(target, 24);
    if (error.isNotEmpty())
    {
        std::cerr << "error: " << error << std::endl;
        return 1;
    }
    std::cout << "wrote " << target.getFullPathName() << " (" << juce::String(engine.getLengthSeconds(), 2) << " s)" << std::endl;
    return 0;
}

// --analyse <audio files...> (or --analyse --demo): loudness, range and true peak of
// the files mixed together, the same numbers the app shows.
int runAnalyse(const juce::StringArray& args)
{
    seeing_sounds::AudioEngine engine;
    engine.prepare(48000.0, 512);
    if (!loadSong(engine, args, "--analyse"))
        return 1;

    const auto result = seeing_sounds::analyseMix(engine.renderMix(), engine.getSampleRate());
    auto show = [](double v, int places, const char* unit)
    {
        return std::isfinite(v) ? juce::String(v, places) + " " + unit : juce::String("- (too short or silent)");
    };
    auto loudest = -std::numeric_limits<double>::infinity();
    for (auto v : result.shortTerm)
        loudest = juce::jmax(loudest, static_cast<double>(v));

    std::cout << "length           " << juce::String(engine.getLengthSeconds(), 2) << " s" << std::endl
              << "integrated       " << show(result.integrated, 2, "LUFS") << std::endl
              << "loudness range   " << show(result.range, 2, "LU") << std::endl
              << "short term max   " << show(loudest, 2, "LUFS") << std::endl
              << "true peak        " << show(result.truePeak, 2, "dBTP") << std::endl
              << "measured in      " << juce::roundToInt(result.milliseconds) << " ms" << std::endl;
    return 0;
}

// Plays through the real device, then quits the app when the song ends.
class TerminalPlayer final : private juce::Timer
{
public:
    explicit TerminalPlayer(const juce::StringArray& args)
    {
        const auto files = fileArgs(args, "--play");
        const auto secondsText = valueAfter(args, "--seconds");
        limitSeconds = secondsText.isNotEmpty() ? secondsText.getDoubleValue() : 0.0;

        if (files.isEmpty())
        {
            finish(2, "usage: --play <audio files...> [--seconds <s>]");
            return;
        }

        if (const auto error = controller.startAudio(); error.isNotEmpty())
        {
            finish(1, "sound card: " + error);
            return;
        }

        auto* device = controller.getDeviceManager().getCurrentAudioDevice();
        if (device == nullptr)
        {
            finish(1, "no sound card opened");
            return;
        }

        const auto rate = device->getCurrentSampleRate();
        const auto buffer = device->getCurrentBufferSizeSamples();
        std::cout << "device: " << device->getTypeName() << " / " << device->getName() << std::endl
                  << "        " << rate << " Hz, " << buffer << " frames = "
                  << juce::String(1000.0 * buffer / rate, 2) << " ms per buffer, output latency "
                  << juce::String(1000.0 * (buffer + device->getOutputLatencyInSamples()) / rate, 2) << " ms" << std::endl;

        if (!loadAll(controller.getEngine(), files))
        {
            finish(1, {});
            return;
        }

        controller.getEngine().play();
        started = juce::Time::getMillisecondCounterHiRes();
        startTimer(50);
    }

private:
    void timerCallback() override
    {
        auto& engine = controller.getEngine();
        const auto elapsed = (juce::Time::getMillisecondCounterHiRes() - started) / 1000.0;
        if (!engine.isPlaying() || (limitSeconds > 0.0 && elapsed >= limitSeconds))
        {
            engine.pause();
            std::cout << "played " << juce::String(elapsed, 2) << " s" << std::endl;
            finish(0, {});
        }
    }

    void finish(int code, const juce::String& message)
    {
        stopTimer();
        if (message.isNotEmpty())
            std::cerr << "error: " << message << std::endl;
        controller.stopAudio();
        juce::JUCEApplicationBase::getInstance()->setApplicationReturnValue(code);
        juce::JUCEApplicationBase::quit();
    }

    seeing_sounds::EngineController controller;
    double limitSeconds = 0.0;
    double started = 0.0;
};

class MainComponent final : public juce::Component
{
public:
    MainComponent()
        : browser(makeBrowserOptions(engineController))
    {
        setOpaque(true);
        addAndMakeVisible(browser);
        setSize(1360, 800);
        browser.goToURL(Browser::getResourceProviderRoot());

        // Engine events reach the page as window.__JUCE__.backend.addEventListener("engine", ...)
        // with { type, payload }.
        engineController.onEvent = [this](const juce::String& type, const juce::var& payload)
        {
            auto* event = new juce::DynamicObject();
            event->setProperty("type", type);
            event->setProperty("payload", payload);
            browser.emitEventIfBrowserIsVisible("engine", juce::var(event));
        };
        engineController.startAudio();

        if (liveReloadEnabled())
            uiWatcher = std::make_unique<UiWatcher>(juce::File{ SEEING_SOUNDS_UI_DIR }, [this](bool cssOnly)
            {
                if (cssOnly)
                    browser.evaluateJavascript(swapStylesheets);
                else
                    browser.refresh();
            });
    }

    ~MainComponent() override
    {
        engineController.onEvent = nullptr;
        if (engineController.getEngine().isRecording())
            engineController.pause();          // keep the take
        engineController.saveSession();        // it opens where you left off
        engineController.stopAudio();
    }

    void resized() override
    {
        browser.setBounds(getLocalBounds());
    }

private:
    // Declaration order matters: the controller must outlive the browser callback.
    seeing_sounds::EngineController engineController;
    Browser browser;
    std::unique_ptr<UiWatcher> uiWatcher;
};

class MainWindow final : public juce::DocumentWindow
{
public:
    MainWindow()
        : DocumentWindow("Seeing Sounds",
                         juce::Colour(0xff11141b),
                         juce::DocumentWindow::allButtons)
    {
        setUsingNativeTitleBar(true);
        setResizable(true, true);
        setContentOwned(new MainComponent(), true);
        centreWithSize(1360, 800);
        setVisible(true);
    }

    void closeButtonPressed() override
    {
        juce::JUCEApplication::getInstance()->systemRequestedQuit();
    }
};

class SeeingSoundsApplication final : public juce::JUCEApplication
{
public:
    const juce::String getApplicationName() override { return "Seeing Sounds"; }
    const juce::String getApplicationVersion() override { return "0.1.0"; }
    bool moreThanOneInstanceAllowed() override { return true; }

    void initialise(const juce::String& commandLine) override
    {
        const auto args = tokenise(commandLine);

        if (const auto at = args.indexOf("--scan-plugins"); at >= 0 && args.size() > at + 3)
        {
           #if JUCE_MAC
            juce::Process::setDockIconVisible(false);
           #endif
            setApplicationReturnValue(seeing_sounds::PluginLibrary::runHelper(juce::File(args[at + 1]), juce::File(args[at + 2]),
                                                                             args[at + 3].getIntValue()));
            quit();
            return;
        }

        if (args.contains("--test-one"))
        {
            setApplicationReturnValue(runTestOne(args));
            quit();
            return;
        }

        if (args.contains("--list-plugins"))
        {
            setApplicationReturnValue(runPluginReport(args));
            quit();
            return;
        }

        if (args.contains("--render"))
        {
            setApplicationReturnValue(runRender(args));
            quit();
            return;
        }

        if (args.contains("--analyse") || args.contains("--analyze"))
        {
            auto spelled = args;   // both spellings work
            for (auto& arg : spelled)
                if (arg == "--analyze")
                    arg = "--analyse";
            setApplicationReturnValue(runAnalyse(spelled));
            quit();
            return;
        }

        if (args.contains("--play"))
        {
            player = std::make_unique<TerminalPlayer>(args);
            return;
        }

        if (const auto at = args.indexOf("--self-test"); at >= 0 && args.size() > at + 1)
        {
            selfTestFile() = juce::File::getCurrentWorkingDirectory().getChildFile(args[at + 1]);
            selfTestFile().deleteFile();
            juce::Timer::callAfterDelay(120000, [this]
            {
                std::cerr << "self test: the page never reported back" << std::endl;
                setApplicationReturnValue(2);
                quit();
            });
        }

        mainWindow = std::make_unique<MainWindow>();
    }

    void shutdown() override
    {
        mainWindow.reset();
        player.reset();
    }

    void systemRequestedQuit() override { quit(); }
    void anotherInstanceStarted(const juce::String&) override {}

private:
    std::unique_ptr<MainWindow> mainWindow;
    std::unique_ptr<TerminalPlayer> player;
};
}

START_JUCE_APPLICATION(SeeingSoundsApplication)
