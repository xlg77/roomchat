#!/bin/bash
# Screenshots of the released APK and the APK built from this branch.
set -x
mkdir -p shots
PKG=com.xlg77.roomchatoverlay
# Tap the nickname dialog's close button (closing it does not join the chat).
tap_close() {
  adb shell uiautomator dump /sdcard/ui.xml && adb pull /sdcard/ui.xml ui.xml
  python3 - <<'PY' > tap.txt
import re
xml = open('ui.xml', encoding='utf-8').read()
for node in re.findall(r'<node [^>]*>', xml):
    if re.search(r'(text|content-desc)="(×|닫기[^"]*)"', node):
        a, b, c, d = map(int, re.search(r'bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"', node).groups())
        print((a + c) // 2, (b + d) // 2)
        break
PY
  [ -s tap.txt ] && adb shell input tap $(cat tap.txt)
}
shoot() {
  adb install -r "$1" || return 1
  adb shell am start -W -n $PKG/.MainActivity
  sleep 30
  adb shell am force-stop $PKG
  adb shell am start -W -n $PKG/.MainActivity
  sleep 40
  adb exec-out screencap -p > shots/$2-1.png
  tap_close
  sleep 8
  adb exec-out screencap -p > shots/$2-2.png
  adb uninstall $PKG
}
shoot released.apk released
shoot android-overlay/app/build/outputs/apk/debug/app-debug.apk new
