#pragma once

#include <JuceHeader.h>

#include "AudioEngine.h"

#include <atomic>
#include <functional>
#include <map>

namespace seeing_sounds
{
// Which plug-ins this computer has.
//
// Audio Units are listed straight from macOS without loading any of them, so they show
// up at once. VST3 and LV2 have to be opened to learn what's inside, so that happens
// in a helper copy of the app: if a plug-in crashes or hangs, only the helper goes, the
// plug-in is skipped from then on, and the scan carries on. Results are remembered.
class PluginLibrary final : private juce::Thread
{
public:
    PluginLibrary(juce::AudioPluginFormatManager& formats, juce::File cacheFile);
    ~PluginLibrary() override;

    void refresh();   // lists Audio Units in the background, once the formats are registered
    const juce::Array<juce::PluginDescription>& getAll() const noexcept { return all; }
    juce::StringArray getSkipped() const { return skipped; }
    bool hasScanned() const noexcept { return everScanned; }
    std::unique_ptr<juce::PluginDescription> find(const juce::String& identifier) const;

    // Opens every VST3 / LV2 that's new since last time (or all of them, skipped ones too).
    void scan(bool everything);
    bool isScanning() const noexcept { return isThreadRunning(); }

    // On the message thread. progress(name, done, total) as it goes, then changed().
    std::function<void(const juce::String& name, int done, int total)> onProgress;
    std::function<void()> onChanged;   // the list changed
    std::function<void()> onScanned;   // a scan finished

    // The helper's side: --scan-plugins <list> <results> <first>
    static int runHelper(const juce::File& list, const juce::File& results, int first);

private:
    struct Item { juce::String format, file; };

    void run() override;
    void listAudioUnits();
    void rebuild();
    void load();
    void save() const;
    void finish(juce::Array<juce::PluginDescription> found, juce::StringArray failed);

    juce::AudioPluginFormatManager& formats;
    juce::File cache;
    juce::Array<juce::PluginDescription> all, scanned, audioUnits;
    juce::ThreadPool lister{ juce::ThreadPoolOptions{}.withThreadName("SS AU list").withNumberOfThreads(1) };
    juce::StringArray skipped, seenFiles;
    bool everScanned = false;
    std::vector<Item> work;

    JUCE_DECLARE_WEAK_REFERENCEABLE(PluginLibrary)
};

// The window a plug-in draws its own controls in.
class PluginWindow final : public juce::DocumentWindow
{
public:
    PluginWindow(SlotPtr slot, const juce::String& title, std::function<void()> onClose, std::function<void()> onSpace);
    ~PluginWindow() override;

    void closeButtonPressed() override;
    bool keyPressed(const juce::KeyPress& key) override;

private:
    SlotPtr slot;
    std::function<void()> closed, space;
};
}
