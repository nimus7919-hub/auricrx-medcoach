import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus, Linking, Platform } from 'react-native';
import * as Application from 'expo-application';
import Constants from 'expo-constants';
import { API_BASE } from '../config/api';
import StoreUpdateModal from '../components/StoreUpdateModal';
import {
  buildStoreOpenUrls,
  decideStoreUpdatePopup,
  fetchStoreVersionInfo,
  openStoreUrls,
  shouldRecheckOnForeground,
  type StoreVersionInfo,
} from '../services/updateNotice/storeUpdatePopup';

function installedInfo() {
  const version = Application.nativeApplicationVersion || Constants.expoConfig?.version || null;
  const build = Application.nativeBuildVersion || null;
  return {
    version: version ? String(version).trim() : null,
    build: build ? String(build).trim() : null,
  };
}

/**
 * Shows the "update available" popup when the store has a newer version than the
 * installed native build. Checks on app open and when returning to the foreground
 * (at most once every 12 hours). Any failure means no popup.
 */
export default function StoreUpdatePopupHost() {
  const [visible, setVisible] = useState(false);
  const [required, setRequired] = useState(false);
  const remoteRef = useRef<StoreVersionInfo | null>(null);
  const dismissedRef = useRef(false);
  const lastCheckRef = useRef<number | null>(null);
  const runningRef = useRef(false);

  const runCheck = useCallback(async () => {
    const platform = Platform.OS;
    if (platform !== 'ios' && platform !== 'android') return;
    if (typeof __DEV__ !== 'undefined' && __DEV__) return;
    if (runningRef.current) return;
    runningRef.current = true;
    lastCheckRef.current = Date.now();
    try {
      const remote = await fetchStoreVersionInfo({ platform, apiBase: API_BASE });
      remoteRef.current = remote;
      const decision = decideStoreUpdatePopup({
        platform,
        installed: installedInfo(),
        remote,
        dismissedThisSession: dismissedRef.current,
      });
      setRequired(decision.show ? decision.required : false);
      setVisible(decision.show);
    } catch {
      // Never block the app because of the update check.
    } finally {
      runningRef.current = false;
    }
  }, []);

  useEffect(() => {
    runCheck();
    const sub = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state === 'active' && shouldRecheckOnForeground(lastCheckRef.current, Date.now())) runCheck();
    });
    return () => sub.remove();
  }, [runCheck]);

  const onLater = useCallback(() => {
    if (required) return;
    dismissedRef.current = true;
    setVisible(false);
  }, [required]);

  const onUpdate = useCallback(async () => {
    const platform = Platform.OS;
    if (platform !== 'ios' && platform !== 'android') return;
    const urls = buildStoreOpenUrls(platform, remoteRef.current?.storeUrl);
    if (!urls) return;
    await openStoreUrls(urls, Linking);
    // Required updates keep the popup open so the patient returns to it after the store.
  }, []);

  if (!visible) return null;
  return <StoreUpdateModal visible={visible} required={required} onUpdate={onUpdate} onLater={onLater} />;
}
