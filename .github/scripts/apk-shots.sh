#!/bin/bash
# Screenshots of the floating overlay, released APK and this branch's APK.
set -x
mkdir -p shots
PKG=com.xlg77.roomchatoverlay
shoot() {
  adb install -r "$1" || return 1
  adb shell appops set $PKG SYSTEM_ALERT_WINDOW allow
  adb shell pm grant $PKG android.permission.POST_NOTIFICATIONS
  adb shell am start -W -n $PKG/.MainActivity
  sleep 30
  adb shell am force-stop $PKG
  adb shell am start -W -n $PKG/.MainActivity
  sleep 30
  adb shell input tap $3 $4          # "오버레이 켜기"
  sleep 8
  adb shell input keyevent 3         # home screen
  sleep 6
  adb exec-out screencap -p > shots/$2-bubble.png
  adb shell input tap 102 610        # the R button
  sleep 30
  adb exec-out screencap -p > shots/$2-panel.png
  adb shell input tap 900 360        # close the nickname dialog
  sleep 10
  adb exec-out screencap -p > shots/$2-chat.png
  adb shell input tap 834 276        # room picker
  sleep 8
  adb exec-out screencap -p > shots/$2-rooms.png
  adb logcat -b crash -d > shots/$2-crash.txt; adb logcat -b crash -c
  adb uninstall $PKG
}

shoot android-overlay/app/build/outputs/apk/debug/app-debug.apk new 838 170
shoot released.apk released 214 340
