#!/bin/bash
# Screenshots of the released APK and the APK built from this branch.
set -x
mkdir -p shots
PKG=com.xlg77.roomchatoverlay
shoot() {
  adb install -r "$1" || return 1
  adb shell am start -W -n $PKG/.MainActivity
  sleep 30
  adb shell am force-stop $PKG
  adb shell am start -W -n $PKG/.MainActivity
  sleep 40
  adb exec-out screencap -p > shots/$2-1.png
  adb shell input tap $3 $4
  sleep 8
  adb exec-out screencap -p > shots/$2-2.png
  adb uninstall $PKG
}
shoot released.apk released 964 880
shoot android-overlay/app/build/outputs/apk/debug/app-debug.apk new 962 746
