# JUCE bug: LV2 host drops ungrouped audio ports that share a designation

A draft report for the JUCE team (forum or GitHub issues). It isn't filed yet.

**JUCE version:** 9.0.7 (`ae9ad0d`)
**Platform:** Linux, Ubuntu 24.04 / Linux Mint 22.3, x86_64
**Plug-in:** x42 "Stereo DJ X-Fade" (`http://gareus.org/oss/lv2/xfade`), Ubuntu
package `x42-plugins` 20230915+ds-1build2

## What happens

Hosting the plug-in crashes on the first `processBlock` (SIGSEGV inside
`xfade.so`, called from `LV2AudioPluginInstanceHeadless::processBlockImpl`).

## Why

The plug-in has four audio inputs and two audio outputs. None of them are in a
port group, but each one has a channel designation:

| Port | Symbol | Designation |
|---|---|---|
| 3 | `inA_left` | `pg:left` |
| 4 | `inA_right` | `pg:right` |
| 5 | `inB_left` | `pg:left` |
| 6 | `inB_right` | `pg:right` |
| 7 | `out_left` | `pg:left` |
| 8 | `out_right` | `pg:right` |

JUCE reports one 2-channel input bus (`getTotalNumInputChannels() == 2`,
`getBusCount(true) == 1`), even after `enableAllBuses()`. Two of the four input
ports get no channel in the IO map, so `connectPorts()` connects them to `nullptr`. The plug-in
reads them in `run()` and crashes.

All four inputs land in one ungrouped group (`findStableBusOrder` in
`juce_LV2Common.h`). Its bus layout comes from `ParsedGroup::getEquivalentSet()`,
which calls `AudioChannelSet::addChannel()` once per port designation. An
`AudioChannelSet` is a set of channel *types*, so adding `left` twice still gives
one `left`. The four ports come out as plain stereo, and two of them are never
given a channel.

## Expected

Every mandatory audio port gets a buffer. For example, when ungrouped ports repeat
a designation, `getEquivalentSet()` could fall back to
`AudioChannelSet::discreteChannels (info.size())`, as it already does for ports
with an unknown designation. At the very least, no required port should be connected to
`nullptr`: the LV2 spec requires hosts to connect all non-optional ports before
`run()`.

## Reproduce

```bash
sudo apt install x42-plugins
```

Then load "Stereo DJ X-Fade" in any JUCE host and process one block. We
reproduced it with this terminal test in our app, which uses the standard
`AudioPluginFormatManager::createPluginInstance` and `processBlock`:

```bash
scripts/ss plugins --load --only "X-Fade"
```

That prints `[LV2] Stereo DJ X-Fade  (Robin Gareus)  CRASHED`. In the same test,
301 other LV2 plug-ins load and run fine.
