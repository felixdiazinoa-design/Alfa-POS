
import React, { useState, useRef } from 'react';
import { Capacitor } from '@capacitor/core';
import { Delete, Fingerprint, User as UserIcon } from 'lucide-react';
import { User as UserType, TerminalConfig } from '../types';
import { biometricService } from '../services/BiometricAuthService';
import AccessibilityToggle from './AccessibilityToggle';
import AlfaBrandMark from './AlfaBrandMark';
import './LoginScreen.css';
import {
  beginPosInteraction,
  expectInteractionRender,
  markInteractionStage,
  markInteractionStateUpdate,
  markRenderEnd,
  markRenderStart,
} from '../utils/interactionPerformance';

const suppressNativeSoftKeyboardForPin = Capacitor.isNativePlatform();

interface LoginScreenProps {
  onLogin: (user: UserType) => void;
  subVertical: string;
  availableUsers: UserType[];
  config: TerminalConfig;
}

const LoginScreen: React.FC<LoginScreenProps> = ({ onLogin, subVertical, availableUsers, config }) => {
  markRenderStart('LOGIN_PIN');
  const [pin, setPin] = useState('');
  const [error, setError] = useState(false);
  const [selectedUser, setSelectedUser] = useState<UserType | null>(null);
  const [biometricError, setBiometricError] = useState(false);
  const [biometricFailCount, setBiometricFailCount] = useState(0);
  const [isHardwareAvailable, setIsHardwareAvailable] = useState(false);
  const [isExternalReaderListening, setIsExternalReaderListening] = useState(false);
  const [buildVersion, setBuildVersion] = useState<string>('');
  const pinInputRef = useRef<HTMLInputElement>(null);
  const biometricScanInFlightRef = useRef(false);
  React.useLayoutEffect(() => markRenderEnd('LOGIN_PIN'));
  const usersByPin = React.useMemo(() => {
    const map = new Map<string, UserType>();
    for (const user of availableUsers) {
      if (user.pin && !map.has(user.pin)) map.set(user.pin, user);
    }
    return map;
  }, [availableUsers]);

  const focusPinInput = React.useCallback(() => {
    if (suppressNativeSoftKeyboardForPin) return;
    window.requestAnimationFrame(() => {
      pinInputRef.current?.focus();
    });
  }, []);

  // Check availability on mount
  React.useEffect(() => {
    const initBiometrics = async () => {
      const available = await biometricService.isAvailable();
      setIsHardwareAvailable(available);

      if (config.security?.allowBiometrics && available && biometricFailCount < 3) {
        // Ready for scan
      }
    };
    initBiometrics();
  }, [config.security?.allowBiometrics, biometricFailCount]);

  React.useEffect(() => {
    const loadBuildVersion = async () => {
      const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          const runtimeWindow = window as any;
          let deviceInfo: { versionName?: string; versionCode?: number } | null = null;

          if (typeof runtimeWindow.ClicPOSNativePrinter?.getDeviceInfo === 'function') {
            deviceInfo = await runtimeWindow.ClicPOSNativePrinter.getDeviceInfo();
          } else if (typeof runtimeWindow.AndroidPrinter?.getDeviceInfo === 'function') {
            const raw = runtimeWindow.AndroidPrinter.getDeviceInfo();
            deviceInfo = raw ? JSON.parse(raw) : null;
          }

          if (deviceInfo?.versionName) {
            const versionLabel = deviceInfo.versionCode
              ? `APK v${deviceInfo.versionName} (${deviceInfo.versionCode})`
              : `APK v${deviceInfo.versionName}`;
            setBuildVersion(versionLabel);
            return;
          }
        } catch (error) {
          console.warn('No se pudo leer la versión del compilado:', error);
        }

        await wait(250);
      }

      setBuildVersion('Web');
    };

    void loadBuildVersion();
  }, []);

  const checkLogin = React.useCallback((inputPin: string) => {
    const user = selectedUser?.pin === inputPin ? selectedUser : usersByPin.get(inputPin);
    if (user) {
      onLogin(user);
    } else {
      setError(true);
      setPin('');
    }
  }, [onLogin, selectedUser, usersByPin]);

  const handleKeyPress = React.useCallback((key: string) => {
    const trace = beginPosInteraction('PIN_LOGIN', { source: 'keypad', key: key === 'BACK' ? 'BACK' : key === 'C' ? 'CLEAR' : 'DIGIT' });
    expectInteractionRender(trace, 'LOGIN_PIN');
    setError(false);
    if (key === 'C') {
      setPin('');
    } else if (key === 'BACK') {
      setPin(prev => prev.slice(0, -1));
    } else {
      setPin(prev => {
        if (prev.length < 4) {
          return prev + key;
        }
        return prev;
      });
    }
    markInteractionStateUpdate(trace, 1);
    markInteractionStage(trace, 'HANDLER_END');
    focusPinInput();
  }, [focusPinInput]);

  const handlePinInputChange = React.useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const trace = beginPosInteraction('PIN_LOGIN', { source: 'hardware_input' });
    expectInteractionRender(trace, 'LOGIN_PIN');
    const nextPin = event.target.value.replace(/\D/g, '').slice(0, 4);
    setError(false);
    setPin(nextPin);
    markInteractionStateUpdate(trace, 1);
    markInteractionStage(trace, 'HANDLER_END');
  }, []);

  // Use Effect for auto-check when PIN reaches 4 digits
  React.useEffect(() => {
    if (pin.length === 4) {
      checkLogin(pin);
    }
  }, [pin, checkLogin]);

  // Handle physical keyboard input
  const handleKeyDown = React.useCallback((e: KeyboardEvent) => {
    if (document.activeElement === pinInputRef.current && !suppressNativeSoftKeyboardForPin) {
      return;
    }

    const keypadDigit = e.code.match(/^Numpad([0-9])$/)?.[1];
    const digit = /^[0-9]$/.test(e.key) ? e.key : keypadDigit;

    if (digit) {
      e.preventDefault();
      handleKeyPress(digit);
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      handleKeyPress('BACK');
    } else if (e.key === 'Escape' || e.key === 'c' || e.key === 'C') {
      e.preventDefault();
      handleKeyPress('C');
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (pin.length === 4) checkLogin(pin);
    }
  }, [pin, handleKeyPress, checkLogin]);

  React.useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);

  React.useEffect(() => {
    focusPinInput();
  }, [focusPinInput]);


  const handleBiometricLogin = async () => {
    if (biometricFailCount >= 3) {
      setBiometricError(true);
      return;
    }

    if (biometricScanInFlightRef.current) return;
    biometricScanInFlightRef.current = true;

    try {
      setBiometricError(false);
      // We iterate through available users to find those with registered credentials
      const enrolledUsers = availableUsers.filter(u => u.biometrics?.credentialID);

      if (enrolledUsers.length === 0) {
        alert("No hay usuarios registrados con huella en este dispositivo.");
        return;
      }

      // Collect all credential IDs for multi-user verification
      const credentials = enrolledUsers.map(u => u.biometrics!);

      // Verify and get the matched credentialID back
      const matchedID = await biometricService.verify(credentials);

      if (matchedID) {
        // Find the user that corresponds to the matched ID
        const targetUser = enrolledUsers.find(u => u.biometrics?.credentialID === matchedID);
        if (targetUser) {
          onLogin(targetUser);
        } else {
          handleBioFail();
        }
      } else {
        handleBioFail();
      }
    } catch (e) {
      handleBioFail();
    } finally {
      biometricScanInFlightRef.current = false;
    }
  };

  const handleBioFail = () => {
    setBiometricFailCount(prev => prev + 1);
    setBiometricError(true);
    setTimeout(() => setBiometricError(false), 2000);
  };

  React.useEffect(() => {
    if (!config.security?.allowBiometrics || !isHardwareAvailable) {
      setIsExternalReaderListening(false);
      return;
    }

    const enrolledUsers = availableUsers.filter(user => user.biometrics?.publicKey?.startsWith('sourceafis:'));
    if (enrolledUsers.length === 0) {
      setIsExternalReaderListening(false);
      return;
    }

    let cancelled = false;
    const wait = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

    const listenForFingerprint = async () => {
      const externalReaderAvailable = await biometricService.isExternalReaderAvailable();
      if (cancelled || !externalReaderAvailable) return;

      setIsExternalReaderListening(true);
      const credentials = enrolledUsers.map(user => user.biometrics!);

      while (!cancelled) {
        if (biometricScanInFlightRef.current) {
          await wait(250);
          continue;
        }

        biometricScanInFlightRef.current = true;
        try {
          const matchedID = await biometricService.verify(credentials);
          if (cancelled) return;

          const targetUser = enrolledUsers.find(user => user.biometrics?.credentialID === matchedID);
          if (targetUser) {
            setIsExternalReaderListening(false);
            onLogin(targetUser);
            return;
          }
        } finally {
          biometricScanInFlightRef.current = false;
        }

        if (!cancelled) await wait(500);
      }
    };

    void listenForFingerprint();
    return () => {
      cancelled = true;
      setIsExternalReaderListening(false);
    };
  }, [availableUsers, config.security?.allowBiometrics, isHardwareAvailable, onLogin]);

  const handleUserClick = (user: UserType) => {
    setSelectedUser(user);
    setPin('');
    setError(false);
  };

  const terminalLabel = config.terminalName || config.stationNumber || 'POS-001';

  return (
    <div className="login-alfa-screen">
      <div className="login-alfa-toggle">
        <AccessibilityToggle showLabel={false} className="login-alfa-toggle-button" />
      </div>

      <section className={`login-alfa-card ${error ? 'is-error' : ''}`} aria-label="Acceso de sistema">
        <header className="login-alfa-header">
          <AlfaBrandMark className="login-alfa-logo" tone="on-light" />
          <h1 className="login-alfa-wordmark">
            <span className="login-alfa-wordmark-alfa">ALFA</span>
            <span className="login-alfa-wordmark-pos">-POS</span>
          </h1>
          <p className="login-alfa-subtitle">
            Acceso de sistema{subVertical ? ` · ${subVertical}` : ''}
          </p>
        </header>

        <div className="login-alfa-body">
          {/* Operadores: tarjetas blancas sobre papel; la activa va en teal. */}
          <div className="login-alfa-users" role="group" aria-label="Seleccione el operador">
            {availableUsers.map(u => (
              <button
                key={u.id}
                type="button"
                onClick={() => handleUserClick(u)}
                className={`login-alfa-user ${selectedUser?.id === u.id ? 'is-active' : ''}`}
                aria-pressed={selectedUser?.id === u.id}
              >
                <span className="login-alfa-user-avatar">
                  {u.photo
                    ? <img src={u.photo} alt="" />
                    : <UserIcon size={22} strokeWidth={1.7} aria-hidden="true" />}
                </span>
                <span className="login-alfa-user-name">{u.name.split(' ')[0]}</span>
              </button>
            ))}
          </div>

          {/* PIN: input invisible para teclado físico + cuatro marcas. */}
          <div
            className="login-alfa-pin"
            onClick={suppressNativeSoftKeyboardForPin ? undefined : focusPinInput}
          >
            <input
              ref={pinInputRef}
              type={suppressNativeSoftKeyboardForPin ? 'text' : 'tel'}
              inputMode={suppressNativeSoftKeyboardForPin ? 'none' : 'numeric'}
              pattern={suppressNativeSoftKeyboardForPin ? undefined : '[0-9]*'}
              readOnly={suppressNativeSoftKeyboardForPin}
              autoComplete="off"
              enterKeyHint="done"
              value={pin}
              onChange={handlePinInputChange}
              onKeyDown={(event) => {
                if (event.key === 'Escape' || event.key === 'c' || event.key === 'C') {
                  event.preventDefault();
                  handleKeyPress('C');
                } else if (event.key === 'Enter' && pin.length === 4) {
                  event.preventDefault();
                  checkLogin(pin);
                }
              }}
              className="login-alfa-pin-input"
              aria-label="PIN de acceso"
            />
            <div className={`login-alfa-pin-dots ${error ? 'is-error' : ''}`}>
              {[0, 1, 2, 3].map((i) => (
                <span
                  key={i}
                  className={`login-alfa-pin-dot ${pin.length > i ? 'is-filled' : pin.length === i ? 'is-current' : ''}`}
                />
              ))}
            </div>
          </div>

          <p className="login-alfa-error" role="alert" aria-live="polite">
            {error ? 'PIN Incorrecto. Intente nuevamente.' : ''}
          </p>

          <div className="login-alfa-keypad">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9].map(num => (
              <button
                key={num}
                type="button"
                onClick={() => handleKeyPress(num.toString())}
                className="login-alfa-key"
              >
                {num}
              </button>
            ))}
            <button
              type="button"
              onClick={() => handleKeyPress('C')}
              className="login-alfa-key is-clear"
              aria-label="Limpiar PIN"
            >
              Limpiar
            </button>
            <button
              type="button"
              onClick={() => handleKeyPress('0')}
              className="login-alfa-key"
            >
              0
            </button>
            <button
              type="button"
              onClick={() => handleKeyPress('BACK')}
              className="login-alfa-key is-back"
              aria-label="Borrar último dígito"
            >
              <Delete size={22} aria-hidden="true" />
            </button>
          </div>

          {config.security?.allowBiometrics && isHardwareAvailable && biometricFailCount < 3 && (
            <div className="login-alfa-bio">
              <button
                type="button"
                onClick={handleBiometricLogin}
                className={`login-alfa-bio-button ${biometricError ? 'is-error' : ''}`}
              >
                <Fingerprint size={16} aria-hidden="true" />
                <span>
                  {biometricError
                    ? `No reconocido (${biometricFailCount}/3)`
                    : isExternalReaderListening
                      ? 'Lector listo: coloque el dedo'
                      : 'Login con huella'}
                </span>
              </button>
            </div>
          )}
        </div>

        <footer className="login-alfa-footer">
          <span>Terminal <b>{terminalLabel}</b></span>
          {buildVersion ? (
            <span className="login-alfa-footer-version"><b>{buildVersion}</b></span>
          ) : null}
        </footer>
      </section>
    </div>
  );
};

export default LoginScreen;
