import React, { Suspense, lazy, useState, useEffect, useCallback, useMemo } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { apiFetch, API_URL, getRouteDiagnostics, switchToNextApiRoute } from './api';
import { clearCache, getCached, setCached } from './cache';
import {
  buildPersistScopeKey,
  createScopedPersister,
  createVidyutQueryClient,
  QUERY_CACHE_MAX_AGE_MS,
  setActivePersistScope,
} from './lib/queryClient';
import { DashboardSkeletonCards, ThemeSwitcher } from './components/ui/primitives';
import NetworkErrorBanner from './components/NetworkErrorBanner';
import OfflineSyncBanner from './components/OfflineSyncBanner';
import { registerNativePushNotifications, resetPushRegistrationState } from './utils/pushNotifications';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import PrivacyAndDataDeletion from './components/PrivacyAndDataDeletion';
import AttendanceOnlyPortals, { StudentEnrollmentWindowPrompt } from './components/AttendanceOnlyPortals.jsx';
import PasswordChangeForm from './components/PasswordChangeForm.jsx';
import StudentOnboardingPortal from './components/StudentOnboardingPortal.jsx';
import CompanyLandingPage from './pages/CompanyLandingPage.tsx';
import { extractErrorMessage } from './utils/errorParser.ts';
import { Button, Icon, ProgressBar, TextField } from './components/ui/DesignSystem';
import uiSpecCss from './ui-spec.css?inline';

window.GLOBAL_SILICON_VALLEY_CSS = '';

const DeanPortal = lazy(() => import('./components/DeanPortal'));
const WardenPortal = lazy(() => import('./components/WardenPortal'));
const ClubPortal = lazy(() => import('./components/ClubPortal'));
const StaffPortal = lazy(() => import('./components/StaffPortal'));
const FounderPortal = lazy(() => import('./components/FounderPortal'));
const FacultyAttendancePortal = lazy(() => import('./components/FacultyAttendancePortal'));
const GateSecurityPortal = lazy(() => import('./components/CampusSecurity').then((module) => ({ default: module.GateSecurityPortal })));
const loadStudentPortal = () => import('./components/StudentPortal');
const StudentPortal = lazy(loadStudentPortal);

function ProfileRow({ label, value }) {
  return (
    <div className="ptm-list-row">
      <div className="ptm-list-main">
        <div className="ptm-list-title">{label}</div>
        <div className="ptm-list-sub">{value || '—'}</div>
      </div>
    </div>
  );
}

function ModuleUnavailableNotice() {
  return (
    <div className="ptm-page-wrap">
      <div className="ptm-card" role="status">
        <div className="ptm-section-title">This service is not enabled for your college.</div>
        <div className="ptm-list-sub">Contact your college administrator if you need access.</div>
      </div>
    </div>
  );
}

function profileDraftFromUser(user) {
  const isDS = user?.hostel_block === 'Day Scholar';
  return {
    residence_type: isDS ? 'day_scholar' : 'hosteller',
    hostel_block: isDS ? 'Day Scholar' : (user?.hostel_block || ''),
    wing: isDS ? 'N/A' : (user?.wing || ''),
    room: isDS ? 'N/A' : (user?.room || ''),
    phone: user?.phone || ''
  };
}

const DEFAULT_CAMPUS_DOMAIN = 'svnitcampus.in';
const TENANT_DOMAIN_STORAGE_KEY = 'vidyut_tenant_domain';
const TENANT_CACHE_STORAGE_KEY = 'vidyut_verified_tenant_config_v1';
const BOOTSTRAP_CACHE_STORAGE_KEY = 'vidyut_verified_bootstrap_v1';

function readStoredBootstrapCache() {
  try {
    const raw = localStorage.getItem(BOOTSTRAP_CACHE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeStoredBootstrapCache(payload) {
  try {
    if (payload) {
      localStorage.setItem(BOOTSTRAP_CACHE_STORAGE_KEY, JSON.stringify({
        ...payload,
        cachedAt: Date.now(),
      }));
    }
  } catch {
    // ignore storage errors
  }
}

function readStoredTenantCache() {
  try {
    const raw = localStorage.getItem(TENANT_CACHE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function persistTenantPreferences(domain, tenantConfig) {
  try {
    if (domain) localStorage.setItem(TENANT_DOMAIN_STORAGE_KEY, domain);
    if (tenantConfig) {
      localStorage.setItem(TENANT_CACHE_STORAGE_KEY, JSON.stringify(tenantConfig));
    }
  } catch {
    // ignore localStorage write errors
  }
  try {
    if (domain) {
      await Preferences.set({ key: TENANT_DOMAIN_STORAGE_KEY, value: domain });
    }
    if (tenantConfig) {
      await Preferences.set({ key: TENANT_CACHE_STORAGE_KEY, value: JSON.stringify(tenantConfig) });
    }
  } catch {
    // ignore Capacitor Preferences fallback errors
  }
}

export default function App() {
  const queryClient = useMemo(() => createVidyutQueryClient(), []);
  const queryPersister = useMemo(() => createScopedPersister(), []);
  return (
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={{
        persister: queryPersister,
        maxAge: QUERY_CACHE_MAX_AGE_MS,
      }}
    >
      <Routes>
        <Route path="/" element={Capacitor.isNativePlatform() ? <Navigate to="/app" replace /> : <CompanyLandingPage />} />
        <Route path="/app/*" element={<AuthenticatedApp />} />
        <Route path="/privacy-and-data-deletion" element={<PrivacyAndDataDeletion />} />
        <Route path="*" element={<Navigate to="/app" replace />} />
      </Routes>
    </PersistQueryClientProvider>
  );
}

function AuthenticatedApp() {
  const isNativeApp = Capacitor.isNativePlatform();
  const isStandalonePwa = typeof window !== 'undefined' && (
    window.matchMedia?.('(display-mode: standalone)')?.matches
    || window.navigator?.standalone === true
  );
  const hideInstallButton = isNativeApp || isStandalonePwa;
  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [loginError, setLoginError] = useState(null);
  const [staffUsername, setStaffUsername] = useState('');
  const [staffPassword, setStaffPassword] = useState('');
  const [staffLoginLoading, setStaffLoginLoading] = useState(false);
  const [loginProgress, setLoginProgress] = useState(0);
  const [loginStage, setLoginStage] = useState('');
  const [loginDisplayName, setLoginDisplayName] = useState('');
  const [loginNeedsDeviceCheck, setLoginNeedsDeviceCheck] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(() => localStorage.getItem('vidyut_remember_me') === 'true');
  const [forgotPassword, setForgotPassword] = useState(false);
  const [passwordRequestLoading, setPasswordRequestLoading] = useState(false);
  const [loginNotice, setLoginNotice] = useState('');
  const [tenant, setTenant] = useState(() => readStoredTenantCache());
  const [tenantDomain, setTenantDomain] = useState(() => {
    const stored = localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY);
    if (stored) return stored;
    if (isNativeApp) {
      localStorage.setItem(TENANT_DOMAIN_STORAGE_KEY, DEFAULT_CAMPUS_DOMAIN);
      return DEFAULT_CAMPUS_DOMAIN;
    }
    return '';
  });
  const queryClient = useQueryClient();
  const scopeCollege = tenant?.college_id || tenantDomain || 'PUBLIC';
  const scopeUser = user?.user_id || 'ANON';
  const persistScopeKey = buildPersistScopeKey(scopeCollege, scopeUser);
  useEffect(() => {
    setActivePersistScope(scopeCollege, scopeUser);
  }, [persistScopeKey, scopeCollege, scopeUser]);
  const [tenantDomainConnected, setTenantDomainConnected] = useState(
    () => !isNativeApp || Boolean(localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY) || DEFAULT_CAMPUS_DOMAIN)
  );
  const [editingCampusDomain, setEditingCampusDomain] = useState(false);
  const [tenantDomainLoading, setTenantDomainLoading] = useState(false);
  const [tenantDomainError, setTenantDomainError] = useState('');
  const [hostels, setHostels] = useState(() => getCached('tenant_hostels') || readStoredTenantCache()?.hostels || []);
  const [hostelConfig, setHostelConfig] = useState(() => getCached('tenant_hostel_config') || readStoredTenantCache()?.hostel_config || []);
  const [profileDraft, setProfileDraft] = useState({ residence_type: 'hosteller', hostel_block: '', wing: '', room: '', phone: '' });
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileError, setProfileError] = useState('');
  const [showProfile, setShowProfile] = useState(false);
  const [showPasswordChange, setShowPasswordChange] = useState(false);
  const [showDeleteAccount, setShowDeleteAccount] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteReason, setDeleteReason] = useState('');
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [deleteNotice, setDeleteNotice] = useState('');

  const [deferredPrompt, setDeferredPrompt] = useState(null);
  const [showInstallHelp, setShowInstallHelp] = useState(false);
  const [networkFailure, setNetworkFailure] = useState(() => {
    const failure = getRouteDiagnostics().lastFailure;
    return failure && !failure.suppressed ? failure : null;
  });
  const [routeSwitching, setRouteSwitching] = useState(false);
  const [facultyBleSelection, setFacultyBleSelection] = useState({
    courseCode: '',
    section: '',
    courses: [],
    sections: [],
    liveSessions: [],
  });
  const [routeRetrying, setRouteRetrying] = useState(false);
  const overlayBackHandlerRef = React.useRef(() => false);
  overlayBackHandlerRef.current = () => {
    if (showInstallHelp) {
      setShowInstallHelp(false);
      return true;
    }
    if (showDeleteAccount) {
      setShowDeleteAccount(false);
      return true;
    }
    if (showPasswordChange && !user?.password_reset_required) {
      setShowPasswordChange(false);
      return true;
    }
    if (showProfile) {
      setShowProfile(false);
      return true;
    }
    if (forgotPassword) {
      setForgotPassword(false);
      setLoginError(null);
      setLoginNotice('');
      return true;
    }
    if (editingCampusDomain) {
      setEditingCampusDomain(false);
      setTenantDomainError('');
      return true;
    }
    return false;
  };

  useEffect(() => {
    if (!staffLoginLoading || loginProgress >= 90 || readStoredBootstrapCache()?.user) return undefined;
    const timer = window.setTimeout(() => {
      setLoginProgress((current) => Math.min(current + 10, 90));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [staffLoginLoading, loginProgress]);

  useEffect(() => {
    if (!user?.user_id || !isNativeApp) return;
    void registerNativePushNotifications(user);
  }, [isNativeApp, user]);

  useEffect(() => {
    if (!window.Capacitor?.isNativePlatform?.()) return undefined;
    CapacitorUpdater.notifyAppReady().catch((error) => {
      console.error('Capgo could not confirm the native app boot:', error);
    });
    return undefined;
  }, []);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    let activeController = null;
    const hydrateFromPreferences = async () => {
      try {
        const [{ value: storedDomain }, { value: storedTenantRaw }] = await Promise.all([
          Preferences.get({ key: TENANT_DOMAIN_STORAGE_KEY }),
          Preferences.get({ key: TENANT_CACHE_STORAGE_KEY }),
        ]);
        if (!active) return;
        const resolvedDomain = storedDomain
          || localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY)
          || (isNativeApp ? DEFAULT_CAMPUS_DOMAIN : '');
        if (resolvedDomain && !localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY)) {
          localStorage.setItem(TENANT_DOMAIN_STORAGE_KEY, resolvedDomain);
          setTenantDomain(resolvedDomain);
          if (isNativeApp) setTenantDomainConnected(true);
        }
        if (storedTenantRaw && !readStoredTenantCache()) {
          const parsedTenant = JSON.parse(storedTenantRaw);
          if (parsedTenant && typeof parsedTenant === 'object') {
            localStorage.setItem(TENANT_CACHE_STORAGE_KEY, storedTenantRaw);
            setTenant((current) => current || parsedTenant);
            if (Array.isArray(parsedTenant.hostels)) {
              setHostels((current) => (current.length ? current : parsedTenant.hostels));
              setCached('tenant_hostels', parsedTenant.hostels);
            }
            if (Array.isArray(parsedTenant.hostel_config)) {
              setHostelConfig((current) => (current.length ? current : parsedTenant.hostel_config));
              setCached('tenant_hostel_config', parsedTenant.hostel_config);
            }
          }
        }
      } catch {
        // Preferences are optional outside native runtime
      }
    };
    const loadTenantConfig = () => {
      if (!active || inFlight) return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      const selectedDomain = localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY)
        || (isNativeApp ? DEFAULT_CAMPUS_DOMAIN : '');
      if (isNativeApp && selectedDomain && !localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY)) {
        localStorage.setItem(TENANT_DOMAIN_STORAGE_KEY, selectedDomain);
      }
      const headers = selectedDomain ? { 'X-Campus-Domain': selectedDomain } : undefined;
      apiFetch(`${API_URL}/api/tenant`, {
        headers,
        signal: controller.signal,
        suppressNetworkErrorBanner: true,
      })
        .then(async (response) => {
          if (!response.ok) throw new Error(`College configuration request failed (${response.status}).`);
          return response.json();
        })
        .then((tenantConfig) => {
          if (!active || controller.signal.aborted) return;
          if (isNativeApp && selectedDomain) setTenantDomainConnected(true);
          setTenant((current) => (
            current && JSON.stringify(current) === JSON.stringify(tenantConfig)
              ? current
              : tenantConfig
          ));
          if (Array.isArray(tenantConfig?.hostels)) {
            setHostels(tenantConfig.hostels);
            setCached('tenant_hostels', tenantConfig.hostels);
          }
          if (Array.isArray(tenantConfig?.hostel_config)) {
            setHostelConfig(tenantConfig.hostel_config);
            setCached('tenant_hostel_config', tenantConfig.hostel_config);
          }
          persistTenantPreferences(selectedDomain || DEFAULT_CAMPUS_DOMAIN, tenantConfig);
        })
        .catch((error) => {
          if (!active || controller.signal.aborted || error?.name === 'AbortError') return;
          console.error('Could not load college configuration:', error);
        })
        .finally(() => {
          if (activeController === controller) activeController = null;
          inFlight = false;
        });
    };
    hydrateFromPreferences().finally(() => {
      if (active) loadTenantConfig();
    });
    const refreshInterval = window.setInterval(() => {
      if (!document.hidden) loadTenantConfig();
    }, 30_000);
    window.addEventListener('focus', loadTenantConfig);
    window.addEventListener('vidyut-route-retry', loadTenantConfig);
    return () => {
      active = false;
      window.clearInterval(refreshInterval);
      window.removeEventListener('focus', loadTenantConfig);
      window.removeEventListener('vidyut-route-retry', loadTenantConfig);
      activeController?.abort();
    };
  }, [isNativeApp]);

  useEffect(() => {
    const handleNetworkError = (event) => {
      setNetworkFailure(event?.detail || getRouteDiagnostics().lastFailure);
    };
    const handleNetworkRecovered = () => {
      setNetworkFailure(null);
      setLoginError((current) => (
        current && /Could not reach Vidyut servers|Server unreachable|Failed routes|timed out|offline|Campus Wi-Fi/i.test(current)
          ? null
          : current
      ));
    };
    const handleApiWaking = () => setLoginStage('Waking campus server...');
    window.addEventListener('vidyut-network-error', handleNetworkError);
    window.addEventListener('vidyut-network-recovered', handleNetworkRecovered);
    window.addEventListener('vidyut-api-waking', handleApiWaking);
    return () => {
      window.removeEventListener('vidyut-network-error', handleNetworkError);
      window.removeEventListener('vidyut-network-recovered', handleNetworkRecovered);
      window.removeEventListener('vidyut-api-waking', handleApiWaking);
    };
  }, []);

  const retryTenantRoute = useCallback(async () => {
    window.dispatchEvent(new Event('vidyut-route-retry'));
    const selectedDomain = localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY)
      || (isNativeApp ? DEFAULT_CAMPUS_DOMAIN : '');
    const headers = selectedDomain ? { 'X-Campus-Domain': selectedDomain } : undefined;
    const response = await apiFetch(`${API_URL}/api/tenant`, {
      headers,
      suppressNetworkErrorBanner: false,
    });
    if (response.ok) {
      const tenantConfig = await response.json().catch(() => null);
      if (tenantConfig) {
        setTenant(tenantConfig);
        if (isNativeApp && selectedDomain) setTenantDomainConnected(true);
      }
      setNetworkFailure(null);
      setLoginError(null);
    }
  }, [isNativeApp]);

  const handleSwitchRouteAndRetry = useCallback(async () => {
    if (routeSwitching || routeRetrying) return;
    setRouteSwitching(true);
    try {
      switchToNextApiRoute();
      await retryTenantRoute();
    } catch (error) {
      setNetworkFailure(getRouteDiagnostics().lastFailure || {
        message: extractErrorMessage(error, 'Route retry failed.'),
        failedRoutes: error?.failedRoutes || [],
      });
    } finally {
      setRouteSwitching(false);
    }
  }, [retryTenantRoute, routeRetrying, routeSwitching]);

  const handleRetryNetwork = useCallback(async () => {
    if (routeSwitching || routeRetrying) return;
    setRouteRetrying(true);
    try {
      await retryTenantRoute();
    } catch (error) {
      setNetworkFailure(getRouteDiagnostics().lastFailure || {
        message: extractErrorMessage(error, 'Route retry failed.'),
        failedRoutes: error?.failedRoutes || [],
      });
    } finally {
      setRouteRetrying(false);
    }
  }, [retryTenantRoute, routeRetrying, routeSwitching]);

  const handleStaffLogin = async (event) => {
    event.preventDefault();
    if (staffLoginLoading) return;
    setStaffLoginLoading(true);
    setLoginProgress(10);
    setLoginStage('Verifying your credentials');
    setLoginError(null);
    setLoginDisplayName('');
    try {
      const selectedDomain = localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY)
        || (isNativeApp ? DEFAULT_CAMPUS_DOMAIN : '');
      const response = await apiFetch(`${API_URL}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(selectedDomain ? { 'X-Campus-Domain': selectedDomain } : {})
        },
        body: JSON.stringify({ username: staffUsername, password: staffPassword })
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(extractErrorMessage(data, 'Sign-in failed.'));

      setLoginStage('Loading your account');
      const sessionHeaders = new Headers({ Authorization: `Bearer ${data.token}` });
      if (selectedDomain) sessionHeaders.set('X-Campus-Domain', selectedDomain);
      const accountResponse = await apiFetch(`${API_URL}/api/auth/me`, {
        headers: sessionHeaders,
        suppressNetworkErrorBanner: false,
      });
      const accountData = await accountResponse.json().catch(() => ({}));
      if (!accountResponse.ok || !accountData.user) {
        throw new Error(extractErrorMessage(accountData, 'Your account could not be loaded.'));
      }
      const signedInUser = accountData.user;
      const needsDeviceCheck = (
        signedInUser.role === 'Student' &&
        (tenant?.modules?.class_attendance || tenant?.modules?.hostel_attendance)
      );
      setLoginDisplayName(signedInUser.full_name || signedInUser.user_id);
      setLoginNeedsDeviceCheck(Boolean(needsDeviceCheck));

      if (needsDeviceCheck) {
        setLoginStage('Checking this device');
        try {
          const deviceResponse = await apiFetch(`${API_URL}/api/attendance-v2/device/status`, {
            headers: sessionHeaders,
            suppressNetworkErrorBanner: true,
          });
          if (!deviceResponse.ok) {
            const deviceData = await deviceResponse.json().catch(() => ({}));
            console.warn('Student device status will be checked again in the attendance portal:', extractErrorMessage(deviceData));
          }
        } catch (deviceError) {
          console.warn('Student device status will be checked again in the attendance portal:', deviceError);
        }
        setLoginStage('Loading your dashboard');
      } else {
        setLoginStage('Loading your dashboard');
      }

      setLoginStage('Opening your dashboard');
      localStorage.removeItem('vidyut_session_token');
      localStorage.removeItem('vidyut_user');
      sessionStorage.removeItem('vidyut_session_token');
      sessionStorage.removeItem('vidyut_user');
      const credentialStore = rememberMe ? localStorage : sessionStorage;
      credentialStore.setItem('vidyut_session_token', data.token);
      localStorage.removeItem('vidyut_google_credential');
      credentialStore.setItem('vidyut_user', JSON.stringify(signedInUser));
      setStaffPassword('');
      setProfileDraft(profileDraftFromUser(signedInUser));
      setLoginProgress(100);
      writeStoredBootstrapCache({ user: signedInUser, tenant: tenant || null });
      setUser(signedInUser);
    } catch (error) {
      setLoginProgress(0);
      setLoginStage('');
      setLoginError(extractErrorMessage(error, 'Sign-in failed.'));
    } finally {
      setStaffLoginLoading(false);
    }
  };

  const handleForgotPassword = async (event) => {
    event.preventDefault();
    if (passwordRequestLoading) return;
    setPasswordRequestLoading(true);
    setLoginError(null);
    setLoginNotice('');
    try {
      const selectedDomain = localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY)
        || (isNativeApp ? DEFAULT_CAMPUS_DOMAIN : '');
      const response = await apiFetch(`${API_URL}/api/auth/password-reset-requests`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(selectedDomain ? { 'X-Campus-Domain': selectedDomain } : {})
        },
        body: JSON.stringify({ username: staffUsername })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) {
        throw new Error(extractErrorMessage(data, 'Could not submit the password reset request.'));
      }
      setLoginNotice(data.message);
    } catch (error) {
      setLoginError(extractErrorMessage(error, 'Could not submit the password reset request.'));
    } finally {
      setPasswordRequestLoading(false);
    }
  };

  const handleTenantDomainConnect = async (event) => {
    event.preventDefault();
    const domain = tenantDomain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    if (!domain || /[/:?#@\s]/.test(domain)) {
      setTenantDomainError('Enter the college portal hostname, such as portal.example.edu.');
      return;
    }

    setTenantDomainLoading(true);
    setTenantDomainError('');
    const previousDomain = localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY);
    if (previousDomain !== domain) {
      localStorage.removeItem('vidyut_session_token');
      localStorage.removeItem('vidyut_user');
      sessionStorage.removeItem('vidyut_session_token');
      sessionStorage.removeItem('vidyut_user');
      setUser(null);
      setTenant(null);
    }
    localStorage.setItem(TENANT_DOMAIN_STORAGE_KEY, domain);
    setTenantDomain(domain);

    try {
      const response = await apiFetch(`${API_URL}/api/tenant`, {
        headers: { 'X-Campus-Domain': domain },
        suppressNetworkErrorBanner: false,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(extractErrorMessage(data, 'Could not load this college.'));
      setTenant(data);
      if (Array.isArray(data.hostels)) {
        setHostels(data.hostels);
        setCached('tenant_hostels', data.hostels);
      }
      if (Array.isArray(data.hostel_config)) {
        setHostelConfig(data.hostel_config);
        setCached('tenant_hostel_config', data.hostel_config);
      }
      await persistTenantPreferences(domain, data);
      setTenantDomainConnected(true);
      setEditingCampusDomain(false);
    } catch (error) {
      setTenantDomainConnected(false);
      setTenantDomainError(extractErrorMessage(error, 'Could not load this college.'));
    } finally {
      setTenantDomainLoading(false);
    }
  };

  useEffect(() => {
    const restoreSession = async () => {
      localStorage.removeItem('vidyut_google_credential');
      const credentialStore = localStorage.getItem('vidyut_session_token') ? localStorage : sessionStorage;
      const credential = credentialStore.getItem('vidyut_session_token');
      const cachedUser = credentialStore.getItem('vidyut_user');
      const cachedBootstrap = readStoredBootstrapCache();
      if (credential && (cachedUser || cachedBootstrap?.user)) {
        try {
          const parsed = cachedUser ? JSON.parse(cachedUser) : cachedBootstrap.user;
          setProfileDraft(profileDraftFromUser(parsed));
          setUser(parsed);
          if (!tenant && cachedBootstrap?.tenant) {
            setTenant(cachedBootstrap.tenant);
          }
        } catch {
          credentialStore.removeItem('vidyut_user');
        }
        // Render the cached portal immediately, then validate the session in the background.
        apiFetch(`${API_URL}/api/auth/me`, { suppressNetworkErrorBanner: true })
          .then(async (res) => {
            if (!res.ok) throw new Error('Session expired');
            const data = await res.json();
            credentialStore.setItem('vidyut_session_token', credential);
            localStorage.removeItem('vidyut_google_credential');
            credentialStore.setItem('vidyut_user', JSON.stringify(data.user));
            writeStoredBootstrapCache({ user: data.user, tenant: data.tenant || tenant || null });
            setProfileDraft(profileDraftFromUser(data.user));
            setUser(data.user);
          })
          .catch((error) => {
            if (
              error?.code === 'NETWORK_BLOCKED'
              || error?.code === 'TIMEOUT'
              || error?.code === 'CAPTIVE_PORTAL'
            ) {
              return;
            }
            localStorage.removeItem('vidyut_session_token');
            localStorage.removeItem('vidyut_google_credential');
            localStorage.removeItem('vidyut_user');
            sessionStorage.removeItem('vidyut_session_token');
            sessionStorage.removeItem('vidyut_user');
            setUser(null);
          });
      }
      setAuthReady(true);
    };
    restoreSession();

    const handleBeforeInstallPrompt = (e) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };
    const handleAuthExpired = () => {
      queryClient.clear();
      localStorage.removeItem('vidyut_session_token');
      localStorage.removeItem('vidyut_google_credential');
      localStorage.removeItem('vidyut_user');
      sessionStorage.removeItem('vidyut_session_token');
      sessionStorage.removeItem('vidyut_user');
      setUser(null);
      setShowProfile(false);
      setLoginError('Your session expired. Please sign in again.');
    };
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('vidyut-auth-expired', handleAuthExpired);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('vidyut-auth-expired', handleAuthExpired);
    };
  }, []);

  useEffect(() => {
    if (!user?.user_id || !isNativeApp) return;
    void registerNativePushNotifications(user);
  }, [isNativeApp, user]);

  useEffect(() => {
    if (!window.Capacitor?.isNativePlatform?.()) return undefined;
    let disposed = false;
    let listenerHandle;
    import('@capacitor/app')
      .then(({ App: NativeApp }) => NativeApp.addListener('backButton', ({ canGoBack }) => {
        if (overlayBackHandlerRef.current()) {
          return;
        }
        const event = new Event('vidyut-native-back', { cancelable: true });
        const handled = !window.dispatchEvent(event);
        if (!handled) {
          if (canGoBack) window.history.back();
          else NativeApp.exitApp();
        }
      }))
      .then((handle) => {
        if (disposed) handle.remove();
        else listenerHandle = handle;
      })
      .catch((error) => console.error('Could not register the native back-button handler:', error));
    return () => {
      disposed = true;
      listenerHandle?.remove();
    };
  }, []);

  const handleInstallClick = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') setDeferredPrompt(null);
    } else {
      setShowInstallHelp(true);
    }
  };

  const handleProfileSave = async (e) => {
    e.preventDefault();
    setProfileSaving(true);
    setProfileError('');
    try {
      const payload = profileDraft.residence_type === 'day_scholar'
        ? { hostel_block: 'Day Scholar', wing: 'N/A', room: 'N/A', phone: profileDraft.phone }
        : { hostel_block: profileDraft.hostel_block, wing: profileDraft.wing, room: profileDraft.room, phone: profileDraft.phone };

      const res = await apiFetch(`${API_URL}/api/profile`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(extractErrorMessage(data, 'Could not save your profile.'));
      const credentialStore = localStorage.getItem('vidyut_session_token') ? localStorage : sessionStorage;
      credentialStore.setItem('vidyut_user', JSON.stringify(data.user));
      setProfileDraft(profileDraftFromUser(data.user));
      setUser(data.user);
    } catch (error) {
      setProfileError(extractErrorMessage(error, 'Could not save your profile.'));
    } finally {
      setProfileSaving(false);
    }
  };

  const handleStudentProfileRefresh = useCallback((updatedUser) => {
    setUser((currentUser) => {
      const mergedUser = { ...currentUser, ...updatedUser };
      const credentialStore = localStorage.getItem('vidyut_session_token') ? localStorage : sessionStorage;
      credentialStore.setItem('vidyut_user', JSON.stringify(mergedUser));
      return mergedUser;
    });
  }, []);

  const handlePasswordChangeComplete = useCallback((data) => {
    localStorage.removeItem('vidyut_session_token');
    localStorage.removeItem('vidyut_user');
    sessionStorage.removeItem('vidyut_session_token');
    sessionStorage.removeItem('vidyut_user');
    const credentialStore = localStorage.getItem('vidyut_remember_me') === 'true'
      ? localStorage
      : sessionStorage;
    credentialStore.setItem('vidyut_session_token', data.token);
    credentialStore.setItem('vidyut_user', JSON.stringify(data.user));
    setUser(data.user);
    setShowPasswordChange(false);
  }, []);

  const handleLogout = () => {
    const activeToken = localStorage.getItem('vidyut_session_token')
      || sessionStorage.getItem('vidyut_session_token');
    if (activeToken) {
      apiFetch(`${API_URL}/api/auth/logout`, {
        method: 'POST',
        suppressNetworkErrorBanner: true,
      }).catch(() => {});
    }
    clearCache();
    queryClient.clear();
    resetPushRegistrationState();
    localStorage.removeItem('vidyut_user');
    localStorage.removeItem('vidyut_session_token');
    localStorage.removeItem('vidyut_google_credential');
    sessionStorage.removeItem('vidyut_user');
    sessionStorage.removeItem('vidyut_session_token');
    setUser(null);
    setShowProfile(false);
    setShowDeleteAccount(false);
    setDeletePassword('');
    setDeleteReason('');
    setDeleteError('');
    setDeleteNotice('');
  };

  const handleAccountDeletion = async (event) => {
    event.preventDefault();
    if (deleteLoading) return;
    setDeleteLoading(true);
    setDeleteError('');
    setDeleteNotice('');
    try {
      const response = await apiFetch(`${API_URL}/api/account/deletion-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          current_password: deletePassword,
          reason: deleteReason.trim(),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setDeleteError(extractErrorMessage(data, 'Could not submit account deletion request.'));
        return;
      }
      localStorage.removeItem('vidyut_user');
      localStorage.removeItem('vidyut_session_token');
      localStorage.removeItem('vidyut_google_credential');
      sessionStorage.removeItem('vidyut_user');
      sessionStorage.removeItem('vidyut_session_token');
      setUser(null);
      setShowProfile(false);
      setShowDeleteAccount(false);
      setDeletePassword('');
      setDeleteReason('');
      setLoginNotice(data.message || 'Account deletion request submitted and current session signed out.');
    } catch {
      setDeleteError('Network error while submitting account deletion request.');
    } finally {
      setDeleteLoading(false);
    }
  };

  if (!authReady) {
    return <DashboardSkeletonCards count={3} />;
  }
  if (user?.password_reset_required) {
    return (
      <div className="ptm-root">
        <PasswordChangeForm apiUrl={API_URL} user={user} mandatory onSuccess={handlePasswordChangeComplete} />
      </div>
    );
  }

  const isFounder = user?.role === 'Founder' || user?.user_id === 'FOUNDER';
  const isDayScholar = user?.hostel_block === 'Day Scholar';
  const studentProfileIncomplete =
    user?.role === 'Student' &&
    (!user.hostel_block || !user.phone || (!isDayScholar && (!user.wing || !user.room)));

  const initials = user?.full_name
    ? user.full_name.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase()
    : 'SV';
  const selectedHostelConfig = hostelConfig.find(
    (item) => item.name === profileDraft.hostel_block
  );
  const modules = tenant?.modules || {};
  const canSignIn = !isNativeApp || (
    tenantDomainConnected &&
    tenantDomain.trim().toLowerCase() === (localStorage.getItem('vidyut_tenant_domain') || '')
  );

  return (
    <div className="ptm-root">
      <style>{PAYTM_APPLE_CSS}{uiSpecCss}</style>

      {showInstallHelp ? (
        <div className="ptm-main-container">
          <div className="ptm-page-wrap">
            <div className="ptm-drill-header">
              <button className="ptm-back-btn" onClick={() => setShowInstallHelp(false)}>←</button>
              <h1 className="ptm-page-title">Install Vidyut OS</h1>
            </div>
            <div className="ptm-card">
              <div className="ptm-section-title">Download on Your Phone</div>
              <div className="ptm-list">
                <div className="ptm-list-row">
                  <div className="ptm-avatar-pastel" style={{ background: '#E0F2FE', color: '#0369A1' }}>🤖</div>
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">Android (Chrome / Brave)</div>
                    <div className="ptm-list-sub">Tap the 3-dots menu (⋮) at the top-right and select "Install App" or "Add to Home Screen".</div>
                  </div>
                </div>
                <div className="ptm-list-row">
                  <div className="ptm-avatar-pastel" style={{ background: '#F3E8FF', color: '#6D28D9' }}>🍎</div>
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">iPhone (Safari)</div>
                    <div className="ptm-list-sub">Tap the Share button at the bottom of Safari and tap "Add to Home Screen".</div>
                  </div>
                </div>
              </div>
              <button className="ptm-btn-primary" style={{ marginTop: '16px' }} onClick={() => setShowInstallHelp(false)}>
                Got It, Return to Portal
              </button>
            </div>
          </div>
        </div>
      ) : !user ? (staffLoginLoading ? (
        <div className="ptm-login-screen ptm-login-screen--progress">
          <section className="ptm-login-progress-hero">
            <div className="ptm-login-brand">
              <span className="ptm-login-logo">
                <img src={tenant?.logo_url || '/vidyut-os-mark.svg'} alt="" onError={(event) => { event.currentTarget.style.display = 'none'; }} />
              </span>
              <span className="ptm-login-college">
                <strong>{tenant?.college_name || 'College Portal'}</strong>
                <small className="ptm-login-progress-powered-by">Powered by Vidyut OS</small>
              </span>
            </div>
            <div className="ptm-login-hero-copy">
              <h1 className="ptm-login-progress-heading">Hi, {loginDisplayName || staffUsername || 'there'}.<br />One moment.</h1>
              <p className="ptm-login-progress-description">Setting things up for you.</p>
            </div>
          </section>
          <main className="ptm-login-progress-panel" aria-live="polite">
            <div className="ptm-login-progress-title">
              <span>{loginStage || 'Signing in'}</span>
              <strong className="tabular-nums">{loginProgress}<small>%</small></strong>
            </div>
            <ProgressBar value={loginProgress} label="Sign-in progress" />
            <ol className="ptm-login-progress-steps">
              <li className={loginProgress >= 38 ? 'is-complete' : 'is-active'}>
                <span className="ptm-login-step-indicator">{loginProgress >= 38 ? <Icon name="check" size={16} /> : null}</span>
                Credentials verified
              </li>
              <li className={`${loginNeedsDeviceCheck ? '' : 'is-complete'}${loginNeedsDeviceCheck && loginProgress >= 38 && loginProgress < 78 ? ' is-active' : ''}${loginProgress >= 78 ? ' is-complete' : ''}`}>
                <span className="ptm-login-step-indicator">{loginProgress >= 78 || !loginNeedsDeviceCheck ? <Icon name="check" size={16} /> : null}</span>
                {loginNeedsDeviceCheck ? 'Checking this device' : 'Security check complete'}
              </li>
              <li className={loginProgress >= 78 ? 'is-active' : ''}>
                <span className="ptm-login-step-indicator">{loginProgress >= 100 ? <Icon name="check" size={16} /> : null}</span>
                Loading your dashboard
              </li>
            </ol>
            <div className="ptm-login-skeleton" aria-hidden="true">
              <span /><span /><i /><i />
            </div>
            <footer className="ptm-login-footer"><span><Icon name="lock" size={14} /> Locked to your device</span><span>Powered by Vidyut OS</span></footer>
          </main>
        </div>
      ) : (
        <div className={`ptm-login-screen${forgotPassword ? ' ptm-login-screen--forgot' : ' pt-[max(1.25rem,env(safe-area-inset-top))]'}`}>
          <section className="ptm-login-hero">
            {forgotPassword && (
              <button
                type="button"
                className="ptm-login-back"
                aria-label="Back to sign in"
                onClick={() => {
                  setForgotPassword(false);
                  setLoginError(null);
                  setLoginNotice('');
                }}
              >
                <Icon name="arrow" size={20} />
              </button>
            )}
            <div className="ptm-login-brand">
              <span className="ptm-login-logo">
                <img
                  src={tenant?.logo_url || '/vidyut-os-mark.svg'}
                  alt=""
                  onError={(event) => { event.currentTarget.style.display = 'none'; }}
                />
              </span>
              <span className="ptm-login-college">
                <strong>{tenant?.college_name || 'College Portal'}</strong>
                <small>Powered by Vidyut OS</small>
              </span>
            </div>
            <div className="ptm-login-hero-copy">
              {!forgotPassword && <span className="ptm-login-kicker">VIDYUT OS · CAMPUS PORTAL</span>}
              <h1>{forgotPassword ? <>Forgot your<br />password?</> : <>Welcome<br />back.</>}</h1>
              <p>{forgotPassword
                ? 'Your onboarding desk will review your request and issue a one-time password.'
                : 'Sign in with your roll number to mark attendance, apply for leave and more.'}</p>
            </div>
            {!forgotPassword && !hideInstallButton && <button type="button" className="ptm-install-chip" onClick={handleInstallClick}>
              <Icon name="arrow" size={17} /> Install Vidyut OS
            </button>}
          </section>

          <main className={`ptm-login-box${forgotPassword ? ' ptm-login-box--forgot' : ''}`} aria-labelledby="ptm-login-title">
            <div className="ptm-login-panel-head">
              {!forgotPassword && <span className="ptm-login-kicker">SECURE CAMPUS ACCESS</span>}
              {!forgotPassword && <h2 id="ptm-login-title">Sign in</h2>}
            </div>

            {isNativeApp && !editingCampusDomain && (
              <div className="ptm-campus-bar">
                <span className="ptm-campus-bar-text">
                  Campus: <strong>{tenant?.college_name || tenantDomain || DEFAULT_CAMPUS_DOMAIN}</strong>
                </span>
                <button
                  type="button"
                  className="ptm-login-link ptm-change-campus-link"
                  onClick={() => {
                    setEditingCampusDomain(true);
                    setTenantDomainError('');
                  }}
                >
                  Change campus
                </button>
              </div>
            )}

            {isNativeApp && editingCampusDomain && (
              <form className="ptm-domain-form" onSubmit={handleTenantDomainConnect}>
                <TextField
                  label="College portal domain"
                  id="tenant-domain"
                  autoCapitalize="none"
                  autoComplete="url"
                  placeholder="svnitcampus.in"
                  value={tenantDomain}
                  onChange={(event) => {
                    setTenantDomain(event.target.value);
                    setTenantDomainConnected(false);
                    setTenantDomainError('');
                  }}
                  required
                />
                <div className="ptm-campus-edit-actions">
                  <Button variant="outline" type="submit" disabled={tenantDomainLoading}>
                    {tenantDomainLoading ? 'Connecting…' : 'Connect college'}
                  </Button>
                  <button
                    type="button"
                    className="ptm-login-link"
                    onClick={() => {
                      const stored = localStorage.getItem(TENANT_DOMAIN_STORAGE_KEY) || DEFAULT_CAMPUS_DOMAIN;
                      setTenantDomain(stored);
                      setTenantDomainConnected(true);
                      setTenantDomainError('');
                      setEditingCampusDomain(false);
                    }}
                  >
                    Cancel
                  </button>
                </div>
                {tenantDomainError && <div className="ptm-alert-error" role="alert">{tenantDomainError}</div>}
              </form>
            )}

            <NetworkErrorBanner
              failure={networkFailure}
              onSwitchRouteAndRetry={handleSwitchRouteAndRetry}
              onRetry={handleRetryNetwork}
              switching={routeSwitching}
              retrying={routeRetrying}
              onDismiss={() => setNetworkFailure(null)}
            />
            {loginError && !networkFailure && <div className="ptm-alert-error" role="alert">{loginError}</div>}
            {loginNotice && <div className="ptm-alert-success" role="status">{loginNotice}</div>}

            {forgotPassword ? (
              <form className="ptm-login-form" onSubmit={handleForgotPassword}>
                <TextField
                  label="Roll number"
                  id="forgot-username"
                  icon="user"
                  autoComplete="username"
                  placeholder="e.g. 22CE047"
                  value={staffUsername}
                  onChange={(event) => setStaffUsername(event.target.value)}
                  required
                />
                <Button
                  className="ptm-login-submit"
                  type="submit"
                  disabled={passwordRequestLoading || tenantDomainLoading || !canSignIn}
                  aria-busy={passwordRequestLoading}
                >
                  {passwordRequestLoading ? 'Sending request…' : 'Send request to onboarding desk'}
                </Button>
                <ol className="ptm-reset-steps">
                  <li><span>1</span><div><strong>Request sent</strong><small>The onboarding desk gets your roll number instantly.</small></div></li>
                  <li><span>2</span><div><strong>Desk verifies you</strong><small>They confirm it is you, then reset your password.</small></div></li>
                  <li><span>3</span><div><strong>Sign in with the new one</strong><small>You will be asked to set your own password.</small></div></li>
                </ol>
              </form>
            ) : (
              <form className="ptm-login-form" onSubmit={handleStaffLogin}>
                <TextField
                  label="Roll number / username"
                  id="login-username"
                  icon="user"
                  autoComplete="username"
                  placeholder="e.g. 22CE047"
                  value={staffUsername}
                  onChange={(event) => setStaffUsername(event.target.value)}
                  required
                />
                <label className="v-field" htmlFor="login-password">
                  <span className="v-field__label">Password</span>
                  <span className="v-field__control">
                    <Icon name="lock" className="v-field__icon" />
                    <input
                      id="login-password"
                      className="v-input"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={staffPassword}
                      onChange={(event) => setStaffPassword(event.target.value)}
                      required
                    />
                    <button
                      type="button"
                      className="ptm-password-toggle"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      onClick={() => setShowPassword((current) => !current)}
                    >
                      <Icon name={showPassword ? 'eyeOff' : 'eye'} size={18} />
                    </button>
                  </span>
                </label>
                <div className="ptm-login-options">
                  <label className="ptm-remember">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(event) => {
                        setRememberMe(event.target.checked);
                        localStorage.setItem('vidyut_remember_me', String(event.target.checked));
                      }}
                    />
                    <span>Remember me</span>
                  </label>
                  <button
                    className="ptm-login-link"
                    type="button"
                    onClick={() => {
                      setForgotPassword(true);
                      setLoginError(null);
                      setLoginNotice('');
                    }}
                  >
                    Forgot password?
                  </button>
                </div>
                <Button
                  className="ptm-login-submit"
                  type="submit"
                  disabled={staffLoginLoading || tenantDomainLoading || !canSignIn}
                  aria-busy={staffLoginLoading}
                >
                  {staffLoginLoading ? 'Signing in…' : 'Sign in securely'}
                  {!staffLoginLoading && <Icon name="arrow" />}
                </Button>
                {staffLoginLoading && (
                  <div className="ptm-login-progress-wrap" role="status">
                    <div className="ptm-login-progress-label">
                      <span>{loginStage}</span><strong>{loginProgress}%</strong>
                    </div>
                    <ProgressBar value={loginProgress} label="Sign-in progress" />
                  </div>
                )}
                <p className="ptm-login-note">
                  First time here? Use your 10-character one-time password from your onboarding desk. You will be asked to change it.
                </p>
              </form>
            )}

            <footer className="ptm-login-footer">
              <span><Icon name="lock" size={14} /> Locked to your device</span>
              <a href="/privacy-and-data-deletion" style={{ color: 'inherit', textDecoration: 'underline' }}>
                Privacy &amp; Data Deletion
              </a>
              <span>Powered by Vidyut OS</span>
            </footer>
          </main>
        </div>
      )) : (
        <>
          <header className={`ptm-header${user.role === 'Student' ? ' ptm-header--student' : ''}`}>
            <div className="ptm-header-inner">
              <button type="button" className="ptm-header-left ptm-profile-trigger" onClick={() => setShowProfile(true)} aria-label="Open profile">
                <div className="ptm-user-avatar">{initials}</div>
                <div className="ptm-header-text">
                  <div className="ptm-header-title" title={tenant?.college_name || 'Campus'}>
                    {tenant?.college_name || 'Campus'}
                  </div>
                  <div className="ptm-header-sub" title={user.full_name}>
                    {user.full_name}
                  </div>
                </div>
              </button>
              <div className="ptm-header-actions">
                <ThemeSwitcher compact />
                {!hideInstallButton && (
                  <button className="ptm-install-chip" onClick={handleInstallClick}>
                    <Icon name="arrow" size={16} /><span className="ptm-hide-xs">Install Vidyut OS</span>
                  </button>
                )}
                {!isFounder && (
                  <button className="ptm-logout-btn" onClick={handleLogout}>
                    Sign Out
                  </button>
                )}
              </div>
            </div>
          </header>

          <main className={`ptm-main-container${user.role === 'Student' ? ' ptm-main-container--student' : ''}`}>
            <OfflineSyncBanner />
            <NetworkErrorBanner
              failure={networkFailure}
              onSwitchRouteAndRetry={handleSwitchRouteAndRetry}
              onRetry={handleRetryNetwork}
              switching={routeSwitching}
              retrying={routeRetrying}
              onDismiss={() => setNetworkFailure(null)}
            />
            {user.role === 'Student' && !studentProfileIncomplete && (
              <StudentEnrollmentWindowPrompt apiUrl={API_URL} modules={modules} />
            )}
            <Suspense fallback={
              <DashboardSkeletonCards count={3} />
            }>
              {isFounder && <FounderPortal user={user} apiUrl={API_URL} onLogout={handleLogout} tenantName={tenant?.college_name} />}
              {['admin', 'dean'].includes(String(user.role || '').toLowerCase()) && (
                <DeanPortal
                  user={user}
                  apiUrl={API_URL}
                  modules={modules}
                  tenantName={tenant?.college_name}
                  institutionEmailDomain={tenant?.allowed_email_domain}
                />
              )}
              {user.role === 'Student' && <StudentPortal user={user} apiUrl={API_URL} modules={modules} collegeName={tenant?.college_name} collegeLogo={tenant?.logo_url} onUserUpdate={handleStudentProfileRefresh} onLogout={handleLogout} />}
              {user.role === 'Warden' && <WardenPortal user={user} apiUrl={API_URL} modules={modules} />}
              {user.role === 'Faculty' && modules.class_attendance === true && <AttendanceOnlyPortals user={user} apiUrl={API_URL} modules={modules} onFacultySelectionChange={setFacultyBleSelection} />}
              {user.role === 'Faculty' && modules.class_attendance !== true && <ModuleUnavailableNotice />}
              {String(user.role || '').toLowerCase() === 'faculty' && (
                <FacultyAttendancePortal
                  user={user}
                  apiUrl={API_URL}
                  suggestedCourseCode={facultyBleSelection.courseCode}
                  suggestedSection={facultyBleSelection.section}
                  suggestedCourses={facultyBleSelection.courses}
                  suggestedSections={facultyBleSelection.sections}
                  liveSessions={facultyBleSelection.liveSessions}
                />
              )}
              {user.role === 'BeaconManager' && (modules.class_attendance === true || modules.hostel_attendance === true) && <AttendanceOnlyPortals user={user} apiUrl={API_URL} modules={modules} />}
              {user.role === 'BeaconManager' && modules.class_attendance !== true && modules.hostel_attendance !== true && <ModuleUnavailableNotice />}
              {(user.role === 'Gate Security' || user.role === 'GateSecurity') && tenant?.modules?.gate_outpass === true && <GateSecurityPortal user={user} apiUrl={API_URL} />}
              {(user.role === 'Gate Security' || user.role === 'GateSecurity') && tenant?.modules?.gate_outpass !== true && <ModuleUnavailableNotice />}
              {user.role === 'ClubOrganizer' && modules.event_radar === true && <ClubPortal user={user} apiUrl={API_URL} />}
              {user.role === 'ClubOrganizer' && modules.event_radar !== true && <ModuleUnavailableNotice />}
              {user.role === 'Staff' && modules.grievances === true && <StaffPortal user={user} apiUrl={API_URL} />}
              {user.role === 'Staff' && modules.grievances !== true && <ModuleUnavailableNotice />}
              {user.role === 'StudentOnboarding' && <StudentOnboardingPortal user={user} apiUrl={API_URL} modules={modules} collegeName={tenant?.college_name} />}
            </Suspense>
          </main>

          {showProfile && !studentProfileIncomplete && (
            <div className="ptm-modal-backdrop" onClick={() => setShowProfile(false)}>
              <section className="ptm-modal-card" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
                <button type="button" className="ptm-modal-close" onClick={() => setShowProfile(false)}>×</button>
                <h2 className="ptm-page-title">Your Profile</h2>
                <div className="ptm-list">
                  <ProfileRow label="Name" value={user.full_name} />
                  <ProfileRow label={user.role === 'Student' ? 'Roll Number' : 'Account ID'} value={user.user_id} />
                  {user.role === 'Student' ? (
                    <>
                      <ProfileRow label="Academic Year" value={user.year || 'Not provided'} />
                      <ProfileRow label="Department / Branch" value={user.department || 'Not provided'} />
                      <ProfileRow label="Residence Status" value={isDayScholar ? 'Day Scholar (Non-Hosteller)' : user.hostel_block} />
                      {!isDayScholar && (
                        <>
                          <ProfileRow label="Wing" value={user.wing || 'Not set'} />
                          <ProfileRow label="Room Number" value={user.room || 'Not set'} />
                        </>
                      )}
                      <ProfileRow label="Mobile Number" value={user.phone || 'Not set'} />
                    </>
                  ) : (
                    <>
                      <ProfileRow label="Role" value={user.role} />
                      <ProfileRow label="Department / Office" value={user.department || '—'} />
                      <ProfileRow label="Hostel Scope" value={user.hostel_block || '—'} />
                    </>
                  )}
                  <ProfileRow label="Official Email" value={user.email} />
                </div>
                <button type="button" className="ptm-btn-secondary" onClick={() => setShowPasswordChange(true)}>
                  Change password
                </button>
                <div style={{ marginTop: '14px', paddingTop: '12px', borderTop: '1px solid var(--border-subtle, #E2E8F0)', display: 'grid', gap: '8px' }}>
                  <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-secondary, #64748B)' }}>Appearance</div>
                  <ThemeSwitcher />
                </div>
                <div style={{ marginTop: '14px', paddingTop: '12px', borderTop: '1px solid var(--border-subtle, #E2E8F0)', display: 'grid', gap: '8px' }}>
                  <a
                    href="/privacy-and-data-deletion"
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ fontSize: '12.5px', color: '#0369A1', textDecoration: 'underline', textAlign: 'center' }}
                  >
                    Privacy &amp; Data Deletion Policy
                  </a>
                  {!showDeleteAccount ? (
                    <button
                      type="button"
                      className="ptm-btn-secondary"
                      style={{ color: '#B91C1C', borderColor: '#FECACA' }}
                      onClick={() => {
                        setShowDeleteAccount(true);
                        setDeleteError('');
                        setDeleteNotice('');
                      }}
                    >
                      Request Account &amp; Data Deletion
                    </button>
                  ) : (
                    <form onSubmit={handleAccountDeletion} className="ptm-form-stack" style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: '12px', padding: '12px' }}>
                      <div style={{ fontSize: '12.5px', color: '#991B1B', fontWeight: 600 }}>
                        Confirm with your current password to purge biometric/device bindings and submit your deletion request.
                      </div>
                      {deleteError && <div className="ptm-alert-error">{deleteError}</div>}
                      {deleteNotice && <div className="ptm-sync-note" role="status">{deleteNotice}</div>}
                      <input
                        className="ptm-input"
                        type="password"
                        placeholder="Current password"
                        value={deletePassword}
                        onChange={(event) => setDeletePassword(event.target.value)}
                        autoComplete="current-password"
                        required
                      />
                      <input
                        className="ptm-input"
                        type="text"
                        placeholder="Reason (optional)"
                        maxLength={500}
                        value={deleteReason}
                        onChange={(event) => setDeleteReason(event.target.value)}
                      />
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <button type="submit" className="ptm-btn-secondary" style={{ color: '#FFFFFF', background: '#B91C1C', borderColor: '#B91C1C', flex: 1 }} disabled={deleteLoading}>
                          {deleteLoading ? 'Submitting…' : 'Confirm Deletion Request'}
                        </button>
                        <button type="button" className="ptm-btn-secondary" onClick={() => setShowDeleteAccount(false)}>
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </section>
            </div>
          )}

          {showPasswordChange && (
            <div className="ptm-modal-backdrop" onClick={() => setShowPasswordChange(false)}>
              <section className="ptm-modal-card" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
                <button type="button" className="ptm-modal-close" onClick={() => setShowPasswordChange(false)}>×</button>
                <PasswordChangeForm
                  apiUrl={API_URL}
                  user={user}
                  onSuccess={handlePasswordChangeComplete}
                  onCancel={() => setShowPasswordChange(false)}
                />
              </section>
            </div>
          )}

          {studentProfileIncomplete && (
            <div className="ptm-modal-backdrop">
              <section className="ptm-modal-card" role="dialog" aria-modal="true">
                <span className="ptm-tag-pill">FIRST-TIME STUDENT SETUP</span>
                <h2 className="ptm-page-title">Complete Your Campus Profile</h2>
                <p className="ptm-page-sub" style={{ marginBottom: '14px' }}>
                  Welcome, <strong>{user.full_name} ({user.user_id})</strong>! Are you a Hostel Resident or a Day Scholar?
                </p>

                <div className="ptm-login-tabs" style={{ marginBottom: '14px' }}>
                  <button
                    type="button"
                    className={`ptm-login-tab ${profileDraft.residence_type === 'hosteller' ? 'active' : ''}`}
                    onClick={() => setProfileDraft({ ...profileDraft, residence_type: 'hosteller', hostel_block: '', wing: '', room: '' })}
                  >
                    🏢 Hostel Resident
                  </button>
                  <button
                    type="button"
                    className={`ptm-login-tab ${profileDraft.residence_type === 'day_scholar' ? 'active' : ''}`}
                    onClick={() => setProfileDraft({ ...profileDraft, residence_type: 'day_scholar', hostel_block: 'Day Scholar', wing: 'N/A', room: 'N/A' })}
                  >
                    🏡 Day Scholar
                  </button>
                </div>

                {profileError && <div className="ptm-alert-error">{profileError}</div>}

                <form onSubmit={handleProfileSave} className="ptm-form-stack">
                  {profileDraft.residence_type === 'hosteller' ? (
                    <>
                      <label className="ptm-label">Select College Hostel
                        <select
                          className="ptm-input"
                          value={profileDraft.hostel_block === 'Day Scholar' ? '' : profileDraft.hostel_block}
                          onChange={(event) => setProfileDraft({
                            ...profileDraft,
                            hostel_block: event.target.value,
                            wing: '',
                            room: ''
                          })}
                          required
                        >
                          <option value="">-- Choose Your Hostel Bhawan --</option>
                          {hostels.map((hostel) => (
                            <option key={hostel} value={hostel}>{hostel}</option>
                          ))}
                        </select>
                      </label>
                      <label className="ptm-label">Select Hostel Wing
                        <select
                          className="ptm-input"
                          value={profileDraft.wing === 'N/A' ? '' : profileDraft.wing}
                          onChange={(event) => setProfileDraft({ ...profileDraft, wing: event.target.value })}
                          required
                        >
                          <option value="">-- Choose Your Wing --</option>
                          {(selectedHostelConfig?.wings || []).map((wing) => (
                            <option key={wing} value={wing}>{wing}</option>
                          ))}
                        </select>
                      </label>
                      <label className="ptm-label">Room Number
                        <input
                          className="ptm-input"
                          placeholder="e.g. B-204 or 315"
                          value={profileDraft.room === 'N/A' ? '' : profileDraft.room}
                          onChange={(event) => setProfileDraft({ ...profileDraft, room: event.target.value })}
                          maxLength={20}
                          required
                        />
                      </label>
                    </>
                  ) : (
                    <div style={{ background: '#F0F9FF', border: '1px solid #BAE6FD', borderRadius: '12px', padding: '12px', fontSize: '12.5px', color: '#0369A1' }}>
                      ✨ As a <strong>Day Scholar</strong>, you can use the enabled campus events, clubs, and notice services. Hostel-only services will be hidden.
                    </div>
                  )}

                  <label className="ptm-label">10-Digit Mobile Number
                    <input
                      className="ptm-input"
                      type="tel"
                      placeholder="e.g. 9876543210"
                      value={profileDraft.phone}
                      onChange={(event) => setProfileDraft({ ...profileDraft, phone: event.target.value })}
                      autoComplete="tel"
                      required
                    />
                  </label>
                  <button type="submit" className="ptm-btn-primary" disabled={profileSaving}>
                    {profileSaving ? 'Saving Your Profile…' : `Save & Enter ${tenant?.college_name || 'Campus'} Portal →`}
                  </button>
                </form>
              </section>
            </div>
          )}
        </>
      )}
    </div>
  );
}

const PAYTM_APPLE_CSS = `
  * {
    box-sizing: border-box;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif !important;
    -webkit-font-smoothing: antialiased;
  }

  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    overflow-x: hidden;
    overscroll-behavior-x: none;
    background: var(--bg-canvas, #F5F7FA);
    color: var(--text-primary, #111827);
    font-size: 14px;
    line-height: 1.45;
  }

  h1, h2, h3, h4, .ptm-page-title, .ptm-section-title {
    font-family: 'Plus Jakarta Sans', 'Inter', sans-serif !important;
    letter-spacing: -0.02em;
    color: var(--text-primary, #111827);
  }

  @keyframes ptmSpin {
    0% { transform: rotate(0deg); }
    100% { transform: rotate(360deg); }
  }
  .ptm-wheel-box {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 28px 16px;
    background: #F8FAFC;
    border: 1px solid #E2E8F0;
    border-radius: 16px;
    text-align: center;
    margin: 8px 0;
  }
  .ptm-spinner-wheel {
    width: 42px;
    height: 42px;
    border: 4px solid #DBEAFE;
    border-top: 4px solid #002970;
    border-right: 4px solid #00BAF2;
    border-radius: 50%;
    animation: ptmSpin 0.75s linear infinite;
  }

  .ptm-login-tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
    background: #F1F5F9;
    padding: 5px;
    border-radius: 14px;
    margin-bottom: 18px;
  }
  .ptm-login-tab {
    border: none;
    background: transparent;
    padding: 9px 10px;
    border-radius: 10px;
    font-size: 12.5px;
    font-weight: 700;
    color: #475569;
    cursor: pointer;
    transition: all 0.15s ease;
  }
  .ptm-login-tab.active {
    background: #002970;
    color: #FFFFFF;
    box-shadow: 0 2px 8px rgba(0, 41, 112, 0.18);
  }

  .ptm-root { width: 100%; min-width: 0; min-height: 100vh; min-height: 100svh; display: flex; flex-direction: column; background: var(--bg-canvas, #F8FAFC); color: var(--text-primary, #0F172A); }
  .ptm-profile-trigger { padding: 0; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
  .ptm-modal-backdrop { position: fixed; inset: 0; z-index: 300; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(15, 23, 42, 0.62); }
  .ptm-modal-card { position: relative; width: min(100%, 520px); max-height: min(90vh, 760px); overflow-y: auto; padding: 24px; border-radius: 20px; border: 1px solid var(--border-subtle, #E2E8F0); background: var(--bg-surface, #FFFFFF); color: var(--text-primary, #0F172A); box-shadow: 0 24px 70px rgba(0, 0, 0, 0.25); }
  .ptm-modal-close { position: absolute; top: 10px; right: 12px; border: 0; background: transparent; color: var(--text-secondary, #475569); font-size: 28px; cursor: pointer; }
  .ptm-header { position: sticky; top: 0; z-index: 100; padding-top: env(safe-area-inset-top); background: var(--bg-surface, #FFFFFF); border-bottom: 1px solid var(--border-subtle, #E2E8F0); box-shadow: 0 1px 4px rgba(0, 0, 0, 0.03); }
  .ptm-header-inner { width: 100%; max-width: 1280px; min-width: 0; margin: 0 auto; min-height: 60px; padding: 8px 14px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .ptm-header-left { display: flex; align-items: center; gap: 10px; width: 0; min-width: 0; flex: 1 1 0; overflow: hidden; }
  .ptm-user-avatar { width: 38px; height: 38px; border-radius: 50%; background: var(--bg-elevated, #F1F5F9); color: var(--text-primary, #0F172A); font-weight: 800; font-size: 13px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
  .ptm-header-text { min-width: 0; flex: 1 1 auto; overflow: hidden; }
  .ptm-header-title { display: -webkit-box; min-width: 0; overflow: hidden; color: var(--text-primary, #0F172A); font-size: 16px; font-weight: 800; line-height: 1.2; white-space: normal; overflow-wrap: anywhere; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
  .ptm-header-sub { min-width: 0; overflow: hidden; color: var(--text-secondary, #475569); font-size: 12px; font-weight: 500; white-space: nowrap; text-overflow: ellipsis; }
  .ptm-header-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .ptm-install-chip { background: var(--bg-elevated, #F1F5F9); color: var(--text-primary, #0F172A); border: 1px solid var(--border-subtle, #E2E8F0); padding: 6px 11px; border-radius: 999px; font-size: 12px; font-weight: 700; cursor: pointer; white-space: nowrap; }
  .ptm-logout-btn { background: rgba(225, 29, 72, 0.12); color: var(--status-danger, #E11D48); border: none; padding: 6px 12px; border-radius: 999px; font-size: 12px; font-weight: 700; cursor: pointer; white-space: nowrap; }
  .ptm-login-screen { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 16px; background: var(--bg-canvas, #F8FAFC); }
  .ptm-login-box { width: 100%; max-width: 430px; background: var(--bg-surface, #FFFFFF); border: 1px solid var(--border-subtle, #E2E8F0); border-radius: 22px; padding: 26px 22px; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08); }
  .ptm-login-top-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
  .ptm-brand-pill { background: var(--accent-primary, #0F172A); color: var(--accent-primary-ink, #FFFFFF); padding: 5px 12px; border-radius: 999px; font-size: 11px; font-weight: 800; letter-spacing: 0.04em; }
  .ptm-login-heading { margin: 0 0 4px 0; font-size: 22px; font-weight: 800; color: var(--text-primary, #0F172A); }
  .ptm-login-sub { margin: 0 0 16px 0; font-size: 13px; color: var(--text-secondary, #475569); }
  .ptm-login-progress { height: 3px; overflow: hidden; border-radius: 999px; background: var(--border-subtle, #E2E8F0); }
  .ptm-login-progress span { display: block; width: 20%; height: 100%; background: var(--accent-primary, #0F172A); animation: ptm-login-progress 1.1s ease-in-out infinite; }
  @keyframes ptm-login-progress { from { transform: translateX(-100%); } to { transform: translateX(500%); } }
  .ptm-alert-error { background: rgba(225, 29, 72, 0.10); border: 1px solid rgba(225, 29, 72, 0.28); color: var(--status-danger, #E11D48); padding: 12px; border-radius: 12px; font-size: 13px; font-weight: 600; margin-bottom: 16px; }
  .ptm-alert-success { background: rgba(16, 185, 129, 0.10); border: 1px solid rgba(16, 185, 129, 0.28); color: var(--status-success, #059669); padding: 12px; border-radius: 12px; font-size: 13px; font-weight: 600; margin: 10px 0; }
  .ptm-main-container { flex: 1; width: 100%; min-width: 0; max-width: 1280px; margin: 0 auto; padding: 14px 12px calc(92px + env(safe-area-inset-bottom)); }
  .ptm-shell-layout { display: grid; grid-template-columns: minmax(0, 250px) minmax(0, 1fr); gap: 20px; align-items: start; min-width: 0; }
  .ptm-shell-layout > * { min-width: 0; }
  .ptm-sidebar-desktop { min-width: 0; max-height: calc(100dvh - 88px); overflow-y: auto; overscroll-behavior-y: contain; background: var(--bg-surface, #FFFFFF); border: 1px solid var(--border-subtle, #E2E8F0); border-radius: 18px; padding: 12px; position: sticky; top: 76px; display: flex; flex-direction: column; gap: 4px; box-shadow: 0 2px 8px rgba(15, 23, 42, 0.03); }
  .ptm-side-btn { width: 100%; background: transparent; border: none; border-radius: 12px; padding: 11px 14px; text-align: left; font-size: 13.5px; font-weight: 600; color: var(--text-secondary, #475569); cursor: pointer; display: flex; align-items: center; justify-content: space-between; transition: 0.15s; }
  .ptm-side-btn:hover { background: var(--bg-elevated, #F1F5F9); color: var(--text-primary, #0F172A); }
  .ptm-side-btn.active { background: var(--accent-primary, #0F172A); color: var(--accent-primary-ink, #FFFFFF); font-weight: 700; }
  .ptm-page-wrap { max-width: 880px; min-width: 0; margin: 0 auto; width: 100%; text-align: left; }
  .ptm-drill-header { display: flex; flex-direction: column; align-items: flex-start; text-align: left; gap: 6px; margin-bottom: 14px; width: 100%; }
  .ptm-back-btn { width: 36px; height: 36px; border-radius: 50%; background: var(--bg-surface, #FFFFFF); border: 1px solid var(--border-subtle, #E2E8F0); color: var(--text-primary, #0F172A); font-size: 18px; font-weight: 700; display: flex; align-items: center; justify-content: center; cursor: pointer; }
  .ptm-page-title { margin: 2px 0 0 0; font-size: 22px; font-weight: 800; color: var(--text-primary, #0F172A); text-align: left; line-height: 1.25; }
  .ptm-page-sub { margin: 0; font-size: 13px; color: var(--text-secondary, #475569); text-align: left; }
  .ptm-card { min-width: 0; background: var(--bg-surface, #FFFFFF); border: 1px solid var(--border-subtle, #E2E8F0); border-radius: 16px; padding: 16px; margin-bottom: 16px; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.03); text-align: left; overflow-wrap: anywhere; }
  .ptm-section-title { font-size: 16px; font-weight: 800; color: var(--text-primary, #0F172A); margin: 0 0 12px 0; text-align: left; }
  .ptm-icon-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; text-align: center; }
  .ptm-icon-grid > *, .ptm-mini-grid > *, .ptm-grid-2 > * { min-width: 0; }
  .ptm-icon-tile { background: transparent; border: none; padding: 6px 2px; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: 6px; border-radius: 12px; }
  .ptm-icon-circle { width: 48px; height: 48px; border-radius: 50%; background: var(--accent-primary, #0F172A); color: var(--accent-primary-ink, #FFFFFF); font-size: 20px; display: flex; align-items: center; justify-content: center; position: relative; box-shadow: 0 3px 8px rgba(15, 23, 42, 0.14); }
  .ptm-icon-circle.light { background: var(--bg-elevated, #F1F5F9); color: var(--text-primary, #0F172A); box-shadow: none; border: 1px solid var(--border-subtle, #E2E8F0); }
  .ptm-tile-badge { position: absolute; top: -4px; right: -4px; background: #EF4444; color: #FFFFFF; font-size: 10px; font-weight: 800; padding: 2px 6px; border-radius: 999px; border: 2px solid var(--bg-surface, #FFFFFF); }
  .ptm-icon-label { font-size: 11.5px; font-weight: 600; color: var(--text-primary, #0F172A); line-height: 1.25; }
  .ptm-mini-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 14px; }
  .ptm-mini-card { background: var(--bg-surface, #FFFFFF); border: 1px solid var(--border-subtle, #E2E8F0); border-radius: 16px; padding: 14px; cursor: pointer; text-align: left; box-shadow: 0 1px 4px rgba(15, 23, 42, 0.03); }
  .ptm-mini-btn { margin-top: 8px; width: 100%; background: var(--bg-elevated, #F1F5F9); color: var(--text-primary, #0F172A); border: none; border-radius: 8px; padding: 6px 8px; font-size: 11.5px; font-weight: 700; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ptm-list { display: flex; flex-direction: column; }
  .ptm-list-row { display: flex; align-items: center; gap: 12px; padding: 12px 4px; border-bottom: 1px solid var(--border-subtle, #E2E8F0); cursor: pointer; text-align: left; }
  .ptm-list-row:last-child { border-bottom: none; }
  .ptm-avatar-pastel { width: 42px; height: 42px; border-radius: 50%; background: rgba(245, 158, 11, 0.15); color: var(--status-warning, #D97706); font-weight: 800; font-size: 15px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
  .ptm-list-main { flex: 1; min-width: 0; }
  .ptm-list-title { font-size: 14.5px; font-weight: 700; color: var(--text-primary, #0F172A); margin-bottom: 2px; }
  .ptm-list-sub { font-size: 12.5px; color: var(--text-secondary, #475569); line-height: 1.4; word-break: break-word; }
  .ptm-tag-pill { display: inline-block; margin-top: 4px; background: var(--bg-elevated, #F1F5F9); border: 1px solid var(--border-subtle, #E2E8F0); color: var(--text-secondary, #475569); padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; }
  .ptm-status-badge { padding: 4px 9px; border-radius: 999px; font-size: 11px; font-weight: 700; white-space: nowrap; flex-shrink: 0; }
  .ptm-form-stack { display: flex; flex-direction: column; gap: 12px; text-align: left; }
  .ptm-grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
  .ptm-security-camera { display: block; width: min(100%, 520px); max-height: 60vh; margin: 12px auto; border-radius: 16px; background: #090D16; object-fit: cover; }
  .ptm-label { display: block; font-size: 12px; font-weight: 700; color: var(--text-secondary, #475569); margin-bottom: 5px; }
  .ptm-input { width: 100%; min-width: 0; max-width: 100%; background: var(--bg-surface, #FFFFFF); border: 1.5px solid var(--border-subtle, #E2E8F0); border-radius: 12px; padding: 11px 13px; font-size: 14px; color: var(--text-primary, #0F172A); outline: none; }
  .ptm-input:focus { border-color: var(--accent-primary, #0F172A); }
  .ptm-search-pill { display: flex; align-items: center; gap: 10px; background: var(--bg-surface, #FFFFFF); border: 1.5px solid var(--border-subtle, #E2E8F0); border-radius: 999px; padding: 10px 16px; margin-bottom: 14px; }
  .ptm-search-pill input { border: none; outline: none; width: 100%; font-size: 14px; color: var(--text-primary, #0F172A); background: transparent; }
  .ptm-btn-primary { width: 100%; background: var(--accent-primary, #0F172A); color: var(--accent-primary-ink, #FFFFFF); border: none; border-radius: 12px; padding: 12px 16px; font-size: 14px; font-weight: 700; cursor: pointer; }
  .ptm-btn-secondary { max-width: 100%; background: var(--bg-elevated, #F1F5F9); color: var(--text-primary, #0F172A); border: 1px solid var(--border-subtle, #E2E8F0); border-radius: 10px; padding: 8px 12px; font-size: 12.5px; font-weight: 700; cursor: pointer; white-space: nowrap; }
  .ptm-btn-danger { width: 100%; background: rgba(225, 29, 72, 0.12); color: var(--status-danger, #E11D48); border: 1px solid rgba(225, 29, 72, 0.28); border-radius: 12px; padding: 12px 16px; font-size: 14px; font-weight: 700; cursor: pointer; }
  .ptm-cal-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 5px; }
  .ptm-cal-weekday { text-align: center; font-size: 11px; font-weight: 700; color: var(--text-secondary, #475569); padding: 4px 0; }
  .ptm-cal-cell { height: 62px; background: var(--bg-canvas, #F8FAFC); border: 1px solid var(--border-subtle, #E2E8F0); border-radius: 10px; padding: 5px; display: flex; flex-direction: column; justify-content: space-between; cursor: pointer; overflow: hidden; }
  .ptm-cal-cell.selected { background: var(--accent-soft); border: 2px solid var(--accent-primary); }
  .ptm-cal-cell.empty { background: transparent; border: none; cursor: default; }
  .ptm-cal-daynum { font-size: 12px; font-weight: 700; color: var(--text-primary, #0F172A); }
  .ptm-cal-event-chip { font-size: 9.5px; font-weight: 700; background: var(--accent-primary, #0F172A); color: var(--accent-primary-ink, #FFFFFF); padding: 2px 4px; border-radius: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ptm-row-between { display: flex; justify-content: space-between; align-items: center; gap: 10px; width: 100%; flex-wrap: wrap; }
  .ptm-toast { background: #0F172A; color: #FFFFFF; padding: 12px 16px; border-radius: 12px; font-size: 13px; font-weight: 600; margin-bottom: 14px; cursor: pointer; }
  .ptm-campus-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 8px 12px; margin-bottom: 14px; border-radius: 12px; background: var(--bg-canvas, #F8FAFC); border: 1px solid var(--border-subtle, #E2E8F0); font-size: 12.5px; color: var(--text-secondary, #475569); }
  .ptm-campus-bar-text strong { color: var(--text-primary, #0F172A); font-weight: 700; }
  .ptm-change-campus-link { font-size: 12px; font-weight: 700; }
  .ptm-campus-edit-actions { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 8px; }
  .ptm-skeleton-stack { display: flex; flex-direction: column; gap: 10px; }
  .ptm-skeleton-card { padding: 14px 16px; border-radius: 16px; border: 1px solid var(--border-subtle, #E2E8F0); background: var(--bg-surface, #FFFFFF); display: flex; flex-direction: column; gap: 8px; }
  .ptm-skeleton-line { height: 12px; border-radius: 999px; background: linear-gradient(90deg, rgba(148,163,184,0.12) 25%, rgba(148,163,184,0.24) 50%, rgba(148,163,184,0.12) 75%); background-size: 200% 100%; animation: ptmShimmer 1.3s ease-in-out infinite; }
  .ptm-skeleton-line--title { width: 58%; height: 15px; }
  .ptm-skeleton-line--short { width: 36%; }
  @keyframes ptmShimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
  .pb-24 { padding-bottom: 96px !important; }
  .ptm-sync-note { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; padding: 10px 12px; border: 1px solid rgba(16, 185, 129, 0.28); border-radius: 12px; background: rgba(16, 185, 129, 0.10); color: var(--status-success, #059669); font-size: 12px; font-weight: 600; }
  .ptm-sync-note.error { border-color: rgba(225, 29, 72, 0.28); background: rgba(225, 29, 72, 0.10); color: var(--status-danger, #E11D48); }
  .ptm-sync-retry { flex-shrink: 0; border: 0; background: transparent; color: var(--accent-primary, #0F172A); font-weight: 800; cursor: pointer; }
  .ptm-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  .ptm-event-feedback-summary { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; padding: 10px; border-radius: 10px; background: var(--bg-canvas, #F8FAFC); color: var(--text-secondary, #475569); font-size: 12px; }
  .ptm-event-feedback-summary strong { color: var(--status-warning, #D97706); }
  .ptm-event-feedback-summary p { margin: 4px 0 0; color: var(--text-primary, #0F172A); font-style: italic; overflow-wrap: anywhere; }
  .ptm-event-organizer-actions { display: flex; flex-direction: column; gap: 6px; flex-shrink: 0; }
  .ptm-profile-request { padding: 14px 0; border-bottom: 1px solid var(--border-subtle, #E2E8F0); }
  .ptm-profile-request:last-child { border-bottom: 0; }
  .ptm-profile-request-changes { display: grid; gap: 6px; margin-top: 12px; }
  .ptm-profile-request-change { display: flex; justify-content: space-between; gap: 12px; padding: 8px 10px; border-radius: 9px; background: var(--bg-canvas, #F8FAFC); color: var(--text-secondary, #475569); font-size: 12px; }
  .ptm-profile-request-change strong { color: var(--accent-primary, #0F172A); }
  .ptm-profile-request-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 12px; }
  .ptm-bottom-nav { display: none; position: fixed; bottom: 0; left: 0; right: 0; height: calc(64px + env(safe-area-inset-bottom)); padding: 0 4px env(safe-area-inset-bottom); background: var(--bg-surface, rgba(255, 255, 255, 0.96)); border-top: 1px solid var(--border-subtle, #E2E8F0); justify-content: space-around; align-items: center; z-index: 150; backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); }
  .ptm-bnav-btn { background: none; border: none; display: flex; flex-direction: column; align-items: center; gap: 2px; font-size: 11px; font-weight: 600; color: var(--text-secondary, #475569); cursor: pointer; flex: 1; }
  .ptm-bnav-btn.active { color: var(--accent-primary, #0F172A); font-weight: 800; }
  .ptm-bnav-btn:focus-visible, .ptm-back-btn:focus-visible, .ptm-side-btn:focus-visible, .ptm-icon-tile:focus-visible { outline: 3px solid #38BDF8; outline-offset: 2px; }
  .ptm-btn-primary:disabled, .ptm-btn-secondary:disabled, .ptm-btn-danger:disabled { cursor: wait; opacity: 0.7; }
  .ptm-card table { display: block; width: 100%; max-width: 100%; overflow-x: auto; overscroll-behavior-x: contain; white-space: nowrap; }

  @media (max-width: 1024px) {
    .ptm-shell-layout { grid-template-columns: 1fr; }
    .ptm-sidebar-desktop { display: none; }
    .ptm-bottom-nav { display: flex; justify-content: flex-start; overflow-x: auto; overscroll-behavior-x: contain; }
    .ptm-bnav-btn { flex: 0 0 max(72px, 20%); }
    .ptm-main-container { padding: 12px 12px calc(96px + env(safe-area-inset-bottom)); }
    .ptm-page-wrap { max-width: none; }
    .ptm-input { font-size: 16px; }
    .ptm-bnav-btn { min-height: 44px; }
    .ptm-shell-layout { gap: 12px; }
    .ptm-card, .ptm-page-wrap, .ptm-list-main { min-width: 0; }
    .ptm-event-organizer-actions { flex-wrap: wrap; }
  }
  @media (max-width: 540px) {
    .ptm-hide-xs { display: none; }
    .ptm-cal-cell { height: 54px; }
    .ptm-main-container { padding-left: 10px; padding-right: 10px; }
    .ptm-card { padding: 14px; border-radius: 16px; }
    .ptm-btn-secondary { white-space: normal; overflow-wrap: anywhere; }
    .ptm-icon-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .ptm-icon-tile { min-height: 78px; justify-content: center; }
    .ptm-page-title { font-size: 20px; overflow-wrap: anywhere; }
    .ptm-list-row { gap: 8px; align-items: flex-start; flex-wrap: wrap; }
    .ptm-list-row > .ptm-list-main { flex: 1 1 calc(100% - 54px); }
    .ptm-status-badge { white-space: normal; text-align: center; }
    .ptm-event-organizer-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); width: 100%; max-width: none; flex: 1 0 100%; }
    .ptm-event-organizer-actions > button { width: 100% !important; white-space: normal; }
    .ptm-profile-request-change { flex-direction: column; gap: 2px; }
    .ptm-row-between { align-items: stretch; }
    .ptm-row-between > .ptm-btn-secondary { white-space: normal; }
    .ptm-bottom-nav { justify-content: flex-start; }
    .ptm-bnav-btn { flex-basis: max(72px, 20%); font-size: 10px; }
  }
`;