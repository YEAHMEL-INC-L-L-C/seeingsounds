#include "Plugins.h"

#include <cstdlib>

namespace seeing_sounds
{
namespace
{
void addOnce(juce::Array<juce::PluginDescription>& list, const juce::PluginDescription& d)
{
    for (const auto& have : list)
        if (have.isDuplicateOf(d))
            return;
    list.add(d);
}

juce::PluginDescription describeAudioUnit(juce::AudioPluginFormat& format, const juce::String& identifier)
{
    // "AudioUnit:Synths/aumu,....,...." : the folder says what kind it is.
    juce::PluginDescription d;
    d.fileOrIdentifier = identifier;
    d.pluginFormatName = format.getName();
    d.name = d.descriptiveName = format.getNameOfPluginFromIdentifier(identifier);
    d.isInstrument = identifier.containsIgnoreCase(":Synths/");
    d.category = identifier.fromFirstOccurrenceOf(":", false, false).upToFirstOccurrenceOf("/", false, false);
    d.numInputChannels = d.isInstrument ? 0 : 2;
    d.numOutputChannels = 2;
    return d;
}
}

PluginLibrary::PluginLibrary(juce::AudioPluginFormatManager& formatsIn, juce::File cacheFile)
    : Thread("SS plug-in scan"), formats(formatsIn), cache(std::move(cacheFile))
{
    juce::WeakReference<PluginLibrary> first(this);   // made here, so the scan thread only copies it
    load();
}

PluginLibrary::~PluginLibrary()
{
    stopThread(10000);
    lister.removeAllJobs(true, 10000);
}

std::unique_ptr<juce::PluginDescription> PluginLibrary::find(const juce::String& identifier) const
{
    for (const auto& d : all)
        if (d.createIdentifierString() == identifier)
            return std::make_unique<juce::PluginDescription>(d);
    return nullptr;
}

void PluginLibrary::load()
{
    if (const auto xml = juce::XmlDocument::parse(cache))
    {
        for (auto* child : xml->getChildIterator())
        {
            juce::PluginDescription d;
            if (child->hasTagName("PLUGIN") && d.loadFromXml(*child))
                scanned.add(d);
            else if (child->hasTagName("SEEN"))
                seenFiles.add(child->getStringAttribute("file"));
            else if (child->hasTagName("SKIPPED"))
                skipped.add(child->getStringAttribute("file"));
        }
        everScanned = true;
    }
    listAudioUnits();
}

void PluginLibrary::save() const
{
    juce::XmlElement xml("PLUGINS");
    for (const auto& d : scanned)
        xml.addChildElement(d.createXml().release());
    for (const auto& file : seenFiles)
        xml.createNewChildElement("SEEN")->setAttribute("file", file);
    for (const auto& file : skipped)
        xml.createNewChildElement("SKIPPED")->setAttribute("file", file);
    cache.getParentDirectory().createDirectory();
    xml.writeTo(cache);
}

// macOS lists Audio Units without loading them, but with hundreds installed it can still
// take a while, so it happens off the main thread: the window stays responsive.
void PluginLibrary::refresh()
{
    juce::WeakReference<PluginLibrary> self(this);
    lister.addJob([self, &formats = formats]
    {
        juce::Array<juce::PluginDescription> found;
        for (auto* format : formats.getFormats())
            if (format->getName() == "AudioUnit")
                for (const auto& id : format->searchPathsForPlugins({}, true, true))
                {
                    auto d = describeAudioUnit(*format, id);
                    if (d.category == "Synths" || d.category == "Effects")
                        found.add(std::move(d));
                }
        juce::MessageManager::callAsync([self, found]
        {
            if (auto* library = self.get())
            {
                library->audioUnits = found;
                library->rebuild();
                if (library->onChanged)
                    library->onChanged();
            }
        });
    });
}

void PluginLibrary::listAudioUnits() { rebuild(); }

void PluginLibrary::rebuild()
{
    all = scanned;
    all.addArray(audioUnits);
    std::sort(all.begin(), all.end(), [](const auto& a, const auto& b)
    {
        const auto order = a.name.compareIgnoreCase(b.name);
        return order != 0 ? order < 0 : a.pluginFormatName < b.pluginFormatName;
    });
}

void PluginLibrary::scan(bool everything)
{
    if (isThreadRunning())
        return;

    if (everything)
    {
        scanned.clear();
        seenFiles.clear();
        skipped.clear();
    }

    work.clear();
    juce::StringArray files;
    for (auto* format : formats.getFormats())
    {
        if (format->getName() == "AudioUnit")
            continue;
        // LV2 reports a bundle folder once per plug-in inside it, so drop the repeats.
        auto found = format->searchPathsForPlugins(format->getDefaultLocationsToSearch(), true);
        found.removeDuplicates(false);
        for (const auto& file : found)
        {
            files.add(file);
            if (!seenFiles.contains(file) && !skipped.contains(file))
                work.push_back({ format->getName(), file });
        }
    }

    // Forget plug-ins that have been uninstalled.
    for (auto i = scanned.size(); --i >= 0;)
        if (juce::File::isAbsolutePath(scanned[i].fileOrIdentifier) && !juce::File(scanned[i].fileOrIdentifier).exists())
            scanned.remove(i);

    startThread();
}

void PluginLibrary::run()
{
    juce::Array<juce::PluginDescription> found;
    juce::StringArray failed;
    const juce::TemporaryFile list(".txt"), results(".txt");
    juce::WeakReference<PluginLibrary> self(this);

    juce::StringArray lines;
    for (const auto& item : work)
        lines.add(item.format + "\t" + item.file);
    list.getFile().replaceWithText(lines.joinIntoString("\n"));

    const auto total = static_cast<int>(work.size());
    for (auto next = 0; next < total && !threadShouldExit();)
    {
        results.getFile().replaceWithText({});
        juce::ChildProcess helper;
        if (!helper.start(juce::StringArray{ juce::File::getSpecialLocation(juce::File::currentExecutableFile).getFullPathName(),
                                             "--scan-plugins", list.getFile().getFullPathName(),
                                             results.getFile().getFullPathName(), juce::String(next) }, 0))
            break;

        // Follow its notes. B = began a plug-in, D = what it found, E = finished it.
        auto opened = -1, lineCount = 0;
        auto lastNews = juce::Time::getMillisecondCounter();
        for (;;)
        {
            const auto running = helper.isRunning();
            juce::StringArray notes;
            notes.addLines(results.getFile().loadFileAsString());
            const auto complete = results.getFile().loadFileAsString().endsWithChar('\n') ? notes.size() : notes.size() - 1;
            for (; lineCount < complete; ++lineCount)
            {
                const auto note = notes[lineCount];
                const auto value = note.substring(2);
                if (note.startsWithChar('B'))
                {
                    opened = value.getIntValue();
                    const auto name = juce::File(work[static_cast<size_t>(opened)].file).getFileNameWithoutExtension();
                    juce::MessageManager::callAsync([self, name, done = opened, total]
                    {
                        if (auto* library = self.get(); library != nullptr && library->onProgress)
                            library->onProgress(name, done, total);
                    });
                }
                else if (note.startsWithChar('D'))
                {
                    juce::MemoryOutputStream xmlText;
                    juce::PluginDescription d;
                    if (juce::Base64::convertFromBase64(xmlText, value))
                        if (const auto xml = juce::parseXML(xmlText.toUTF8()); xml != nullptr && d.loadFromXml(*xml))
                            addOnce(found, d);
                }
                else if (note.startsWithChar('E'))
                {
                    next = value.getIntValue() + 1;
                    opened = -1;
                }
                lastNews = juce::Time::getMillisecondCounter();
            }

            if (!running)
                break;
            if (threadShouldExit() || juce::Time::getMillisecondCounter() - lastNews > 45000)   // hung
            {
                helper.kill();
                break;
            }
            sleep(60);
        }

        if (threadShouldExit())
            return;
        if (opened >= 0)   // it went down inside this one
        {
            failed.add(work[static_cast<size_t>(opened)].file);
            next = opened + 1;
        }
        else if (next < total && lineCount == 0)
        {
            break;   // the helper didn't start properly; don't loop for ever
        }
    }

    juce::MessageManager::callAsync([self, found, failed]
    {
        if (auto* library = self.get())
            library->finish(found, failed);
    });
}

void PluginLibrary::finish(juce::Array<juce::PluginDescription> found, juce::StringArray failed)
{
    for (const auto& item : work)
        if (!failed.contains(item.file))
            seenFiles.addIfNotAlreadyThere(item.file);
    for (const auto& file : failed)
        skipped.addIfNotAlreadyThere(file);
    for (const auto& d : found)
        addOnce(scanned, d);
    everScanned = true;
    save();
    rebuild();
    if (onScanned)
        onScanned();
    if (onChanged)
        onChanged();
}

int PluginLibrary::runHelper(const juce::File& list, const juce::File& results, int first)
{
    // A plug-in that crashes here only takes this helper down, and the app skips it.
    // Leave quietly, so macOS doesn't show a "Seeing Sounds quit unexpectedly" box for it.
    juce::SystemStats::setApplicationCrashHandler([](void*) { std::_Exit(70); });

    juce::AudioPluginFormatManager manager;
    juce::addDefaultFormatsToManager(manager);
    juce::StringArray lines;
    lines.addLines(list.loadFileAsString());

    // LV2's plug-in classes are only known once its folders have been read, and without
    // them synths like synthv1 don't say they're instruments.
    for (auto* format : manager.getFormats())
        if (format->getName() == "LV2")
            format->searchPathsForPlugins(format->getDefaultLocationsToSearch(), true);

    for (auto i = first; i < lines.size(); ++i)
    {
        const auto wanted = lines[i].upToFirstOccurrenceOf("\t", false, false);
        const auto file = lines[i].fromFirstOccurrenceOf("\t", false, false);
        results.appendText("B " + juce::String(i) + "\n", false, false, "\n");
        for (auto* format : manager.getFormats())
        {
            if (format->getName() != wanted)
                continue;
            juce::OwnedArray<juce::PluginDescription> found;
            format->findAllTypesForFile(found, file);
            for (const auto* d : found)
                results.appendText("D " + juce::Base64::toBase64(d->createXml()->toString(juce::XmlElement::TextFormat().singleLine())) + "\n",
                                   false, false, "\n");
        }
        results.appendText("E " + juce::String(i) + "\n", false, false, "\n");
    }
    return 0;
}

// ---------------------------------------------------------------------------------
PluginWindow::PluginWindow(SlotPtr slotIn, const juce::String& title, std::function<void()> onClose, std::function<void()> onSpace)
    : DocumentWindow(title, juce::Colour(0xff150a30), DocumentWindow::closeButton | DocumentWindow::minimiseButton),
      slot(std::move(slotIn)), closed(std::move(onClose)), space(std::move(onSpace))
{
    setUsingNativeTitleBar(true);
    auto* editor = slot->plugin->hasEditor() ? slot->plugin->createEditorAndMakeActive() : nullptr;
    if (editor == nullptr)
        editor = new juce::GenericAudioProcessorEditor(*slot->plugin);   // plain sliders for plug-ins with no window
    const auto canResize = editor->isResizable();
    setContentOwned(editor, true);
    setResizable(canResize, false);
    centreWithSize(getWidth(), getHeight());
    setVisible(true);
    toFront(true);
}

PluginWindow::~PluginWindow() { clearContentComponent(); }   // the editor must go before its plug-in

void PluginWindow::closeButtonPressed()
{
    if (closed)
        juce::MessageManager::callAsync(closed);   // this deletes the window, so not from inside it
}

bool PluginWindow::keyPressed(const juce::KeyPress& key)
{
    if (key == juce::KeyPress::spaceKey && space)
    {
        space();
        return true;
    }
    return DocumentWindow::keyPressed(key);
}
}
