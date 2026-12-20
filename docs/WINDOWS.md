# Windows

GitHub builds the Windows app on every push to `desktop-app`
(`.github/workflows/windows.yml`):

1. Fetches JUCE 9.0.7 and Microsoft's WebView2 package.
2. Builds `Seeing Sounds.exe` and the engine checks with Visual Studio 2022.
3. Runs the engine checks, then `Seeing Sounds.exe --self-test`, which opens the real
   window, builds a beat, measures it and exports it.
4. If all of that passes, it uploads `Seeing-Sounds-Windows.zip`.

Download it from the run's page in the Actions tab, under Artifacts.

Differences from the Mac:
- Plug-ins: VST3 (and LV2). Audio Units are Mac-only.
- Sound: WASAPI or DirectSound, set in Options > Audio settings. ASIO is off: it needs
  Steinberg's ASIO SDK under its own licence.
- Not code-signed, so Windows warns the first time it opens.
- Settings, sessions and plug-in lists: `%APPDATA%\Seeing Sounds`.
  Recordings: `Music\Seeing Sounds\Recordings`.

## Publishing a new version

1. On GitHub, open **Actions**, then **Windows build**, then **Run workflow**.
2. Pick the `desktop-app` branch and type a version number, such as `0.1.1`.
3. Press **Run workflow**. After about 20 minutes, a release named `v0.1.1` appears under **Releases** with the zip attached, but only if the build, the engine checks and the self test all passed.

Send that release's link. Leave the version empty for a test build with no release.
