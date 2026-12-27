#!/bin/bash
# Screenshots of the released APK and the APK built from this branch.
set -x
mkdir -p shots
PKG=com.xlg77.roomchatoverlay
shoot() {
  adb install -r "$1" || return 1
  adb shell am start -W -n $PKG/.MainActivity
  sleep 45
  adb exec-out screencap -p > shots/$2-1.png
  # Escape closes the nickname dialog without joining the chat.
  adb shell input keyevent 111
  sleep 8
  adb exec-out screencap -p > shots/$2-2.png
  adb uninstall $PKG
}
shoot released.apk released
shoot android-overlay/app/build/outputs/apk/debug/app-debug.apk new
