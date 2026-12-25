cmake_minimum_required(VERSION 3.22)

# Target the user's Intel Mac and a macOS release compatible with JUCE 9.
# CMAKE_HOST_APPLE because APPLE isn't defined until project() runs.
if(CMAKE_HOST_APPLE)
    set(CMAKE_OSX_ARCHITECTURES "x86_64" CACHE STRING "Seeing Sounds architecture" FORCE)
    set(CMAKE_OSX_DEPLOYMENT_TARGET "10.15.4" CACHE STRING "Minimum macOS deployment target" FORCE)
endif()

project(SeeingSounds VERSION 0.1.0 LANGUAGES C CXX)

# Plug-in hosting per platform:
#   macOS  - Audio Units + VST3 + LV2
#   Linux  - VST3 + LV2 (Audio Units are Apple-only)
#   Windows - VST3 + LV2
# Sound cards: CoreAudio on macOS; ALSA and JACK on Linux. JUCE leaves JACK off by
# default. It loads libjack at run time, so PipeWire's JACK (pw-jack) works with no
# extra link step.
if(APPLE)
    set(SEEING_SOUNDS_AU_HOST PLUGINHOST_AU TRUE)
    set(SEEING_SOUNDS_AU_FLAG JUCE_PLUGINHOST_AU=1)
    set(SEEING_SOUNDS_AUDIO_FLAGS "")
elseif(WIN32)
    # Windows: VST3, and the screen in WebView2 (Edge), linked in so nothing extra
    # needs installing. Sound through WASAPI and DirectSound.
    set(SEEING_SOUNDS_AU_HOST NEEDS_WEBVIEW2 TRUE)
    set(SEEING_SOUNDS_AU_FLAG JUCE_PLUGINHOST_AU=0)
    set(SEEING_SOUNDS_AUDIO_FLAGS JUCE_WASAPI=1 JUCE_DIRECTSOUND=1 JUCE_USE_WIN_WEBVIEW2_WITH_STATIC_LINKING=1)
else()
    set(SEEING_SOUNDS_AU_HOST "")
    set(SEEING_SOUNDS_AU_FLAG JUCE_PLUGINHOST_AU=0)
    set(SEEING_SOUNDS_AUDIO_FLAGS JUCE_JACK=1 JUCE_ALSA=1)
endif()

# JUCE is vendored in this project. The existing build/demo directory is untouched.
add_subdirectory(external/JUCE)

juce_add_gui_app(SeeingSounds
    PRODUCT_NAME "Seeing Sounds"
    COMPANY_NAME "YeahMel"
    VERSION "0.1.0"
    NEEDS_WEB_BROWSER TRUE
    BUNDLE_ID "com.yeahmel.seeingsounds"
    ICON_BIG "${CMAKE_CURRENT_SOURCE_DIR}/assets/ss-logo.png"
    MICROPHONE_PERMISSION_ENABLED TRUE
    MICROPHONE_PERMISSION_TEXT "Seeing Sounds records your vocals and instruments."
    ${SEEING_SOUNDS_AU_HOST}
)

juce_generate_juce_header(SeeingSounds)

# The screen is built into the app, so it works on any computer. On the one that
# built it, the app reads ui/ instead, so edits show up live.
file(GLOB SEEING_SOUNDS_UI_FILES CONFIGURE_DEPENDS
    "${CMAKE_CURRENT_SOURCE_DIR}/ui/*.html" "${CMAKE_CURRENT_SOURCE_DIR}/ui/*.js"
    "${CMAKE_CURRENT_SOURCE_DIR}/ui/*.css" "${CMAKE_CURRENT_SOURCE_DIR}/ui/fonts/*.woff2")
juce_add_binary_data(SeeingSoundsUiData HEADER_NAME SeeingSoundsUi.h NAMESPACE SeeingSoundsUi SOURCES ${SEEING_SOUNDS_UI_FILES})

target_sources(SeeingSounds PRIVATE
    SeeingSoundsApp.cpp
    engine/EngineController.cpp
    engine/Plugins.cpp
    engine/AudioEngine.cpp
    engine/Instruments.cpp
    engine/Chopper.cpp
    engine/Analysis.cpp
    engine/Demo.cpp
)

target_compile_definitions(SeeingSounds PRIVATE
    JUCE_WEB_BROWSER=1
    JUCE_USE_CURL=0
    JUCE_PLUGINHOST_VST3=1
    JUCE_PLUGINHOST_LV2=1
    ${SEEING_SOUNDS_AU_FLAG}
    ${SEEING_SOUNDS_AUDIO_FLAGS}
    SEEING_SOUNDS_UI_DIR="${CMAKE_CURRENT_SOURCE_DIR}/ui"
    JUCE_APPLICATION_NAME_STRING="$<TARGET_PROPERTY:SeeingSounds,JUCE_PRODUCT_NAME>"
    JUCE_APPLICATION_VERSION_STRING="$<TARGET_PROPERTY:SeeingSounds,JUCE_VERSION>"
)

target_link_libraries(SeeingSounds PRIVATE
    SeeingSoundsUiData
    juce::juce_gui_extra
    juce::juce_audio_utils
    juce::juce_recommended_config_flags
    juce::juce_recommended_warning_flags
)

# Headless engine tests: scripts/ss test (not part of the normal build).
juce_add_console_app(SeeingSoundsEngineTests PRODUCT_NAME "Seeing Sounds Engine Tests")
set_target_properties(SeeingSoundsEngineTests PROPERTIES EXCLUDE_FROM_ALL TRUE)
juce_generate_juce_header(SeeingSoundsEngineTests)

target_sources(SeeingSoundsEngineTests PRIVATE
    tests/EngineTests.cpp
    engine/AudioEngine.cpp
    engine/Instruments.cpp
    engine/Chopper.cpp
    engine/Analysis.cpp
    engine/Demo.cpp
)

target_compile_definitions(SeeingSoundsEngineTests PRIVATE
    JUCE_WEB_BROWSER=0
    JUCE_USE_CURL=0
    ${SEEING_SOUNDS_AUDIO_FLAGS}
)

target_link_libraries(SeeingSoundsEngineTests PRIVATE
    juce::juce_audio_utils
    juce::juce_recommended_config_flags
    juce::juce_recommended_warning_flags
)
