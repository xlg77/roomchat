(() => {
  const mobile = window.matchMedia('(max-width: 700px), (pointer: coarse)').matches;
  if (!mobile) return;

  const standalone = () =>
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: fullscreen)').matches ||
    window.navigator.standalone === true;

  // The only install button is the "앱 설치" link: Android gets the APK, iPhone gets home screen steps.
  const link = document.querySelector('.mobile-app-install');
  if (link) {
    const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    // Already installed, or running inside the Android app's WebView.
    link.hidden = standalone() || /; wv\)/.test(navigator.userAgent);
    if (ios) link.addEventListener('click', (event) => {
      event.preventDefault();
      window.alert('Safari의 공유 버튼을 누른 뒤 "홈 화면에 추가"를 선택하세요.');
    });
  }

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/roomchat/sw.js', { scope: '/roomchat/' })
        .catch((error) => console.warn('RoomChat PWA service worker registration failed:', error));
    }, { once: true });
  }
})();