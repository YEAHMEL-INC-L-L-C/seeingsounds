Seeing Sounds - Host Milestone 0.1

This scaffold creates a dedicated JUCE 9.0.7 standalone macOS application that
loads the existing root ui/ files through WebBrowserComponent's ResourceProvider.
It enables JUCE native integration and exposes getNativeStatus() as a bridge
smoke-test endpoint.

Important scope note:
- The existing ui/engine.js remains unchanged and continues using Web Audio.
- This milestone proves the standalone WebKit host and resource packaging path.
- It does NOT yet replace the Web Audio implementation with a native C++ audio engine.
- The C++ EngineController is a bridge bootstrap, not the finished audio engine.
- build/demo is not touched. A separate build/seeing-sounds directory is used.

The app loads UI files from the project ui/ directory at runtime. This is a
development host; a later packaging pass will embed the UI assets inside the .app.
