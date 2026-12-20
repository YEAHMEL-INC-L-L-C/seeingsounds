#pragma once

#include "AudioEngine.h"

namespace seeing_sounds
{
// The original four-track demo loop (Drums, 808, Keys, Lead; 90 BPM, 32 beats),
// made in code at the engine's sample rate. A port of loadDemo() in ui/engine.js.
TrackList makeDemoTracks(double sampleRate);
}
