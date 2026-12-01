import { useEffect } from 'react';

export default function usePortalBackNavigation(page, setPage, onBack) {
  useEffect(() => {
    const handleBack = (event) => {
      if (typeof onBack === 'function' && onBack(event) === true) {
        event.preventDefault();
        return;
      }
      if (page !== 'home') {
        setPage('home');
        event.preventDefault();
      }
    };
    window.addEventListener('vidyut-native-back', handleBack);
    return () => window.removeEventListener('vidyut-native-back', handleBack);
  }, [page, setPage, onBack]);
}
