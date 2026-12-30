/**
 * Doctor subscription screen: current plan, RevenueCat offering packages, purchase, restore,
 * and a link to the store's subscription management.
 *
 * Prices and periods come only from the store (RevenueCat offerings). The plan shown as active or
 * inactive follows the server flag doctorProfiles/{uid}.doctorPlan; the store entitlement is a hint.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Linking, Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { colors } from '../theme/colors';
import {
  manageSubscriptionUrl,
  periodLabelKey,
  resolveDoctorTierStatus,
  type CustomerInfoLike,
  type DoctorProfilePlanLike,
  type PaywallPackage,
} from './doctorEntitlements';
import {
  getDoctorCustomerInfo,
  getPurchasesAvailability,
  loadDoctorPaywallPackages,
  purchaseDoctorPackage,
  restoreDoctorPurchases,
} from './doctorPurchases';

const PRIVACY_NOTICE_BASE = 'https://auricrx-medcoach.onrender.com/privacy-notice';
/** Apple's standard EULA, used when the app has no custom terms page (allowed by App Store review). */
const APPLE_STANDARD_EULA = 'https://www.apple.com/legal/internet-services/itunes/dev/stdeula/';

type Props = {
  profile: DoctorProfilePlanLike;
  language: 'en' | 'es';
  onBack: () => void;
  /** Re-read doctorProfiles/{uid} so the server flag is shown after a purchase or restore. */
  refreshProfile: () => Promise<void>;
};

export default function DoctorSubscriptionScreen({ profile, language, onBack, refreshProfile }: Props) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [available, setAvailable] = useState(false);
  const [packages, setPackages] = useState<PaywallPackage[]>([]);
  const [info, setInfo] = useState<CustomerInfoLike>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const a = getPurchasesAvailability();
      setAvailable(a.available);
      if (a.available) {
        const [pkgs, ci] = await Promise.all([loadDoctorPaywallPackages(), getDoctorCustomerInfo()]);
        setPackages(pkgs);
        setInfo(ci);
      } else {
        setPackages([]);
        setInfo(null);
      }
    } catch {
      setAvailable(false);
      setPackages([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const status = resolveDoctorTierStatus(profile, info);

  const onBuy = async (pkg: PaywallPackage) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await purchaseDoctorPackage(pkg.identifier);
      if (res.status === 'purchased') {
        setInfo(res.customerInfo);
        await refreshProfile().catch(() => undefined);
        setNotice(t('doctorMode.subscription.purchaseDone'));
      } else if (res.status === 'cancelled') {
        setNotice(null);
      } else if (res.status === 'unavailable') {
        setNotice(t('doctorMode.subscription.unavailable'));
      } else {
        setNotice(t('doctorMode.subscription.purchaseFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  const onRestore = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await restoreDoctorPurchases();
      if (res.status === 'restored') {
        setInfo(res.customerInfo);
        await refreshProfile().catch(() => undefined);
        const restored = resolveDoctorTierStatus(profile, res.customerInfo).storeHint === 'paid';
        setNotice(restored ? t('doctorMode.subscription.restoreDone') : t('doctorMode.subscription.restoreNone'));
      } else if (res.status === 'unavailable') {
        setNotice(t('doctorMode.subscription.unavailable'));
      } else {
        setNotice(t('doctorMode.subscription.restoreFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  const onManage = async () => {
    const url = manageSubscriptionUrl(Platform.OS, info?.managementURL ?? null);
    try {
      await Linking.openURL(url);
    } catch {
      setNotice(t('doctorMode.subscription.manageFailed'));
    }
  };

  const openUrl = (url: string) => {
    Linking.openURL(url).catch(() => undefined);
  };

  const storeName = Platform.OS === 'ios' ? t('doctorMode.subscription.storeApple') : t('doctorMode.subscription.storeGoogle');

  return (
    <ScrollView style={styles.content}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>{t('doctorMode.subscription.title')}</Text>
        <TouchableOpacity onPress={onBack}>
          <Text style={styles.headerAction}>{t('common.back')}</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>{t('doctorMode.subscription.currentPlan')}</Text>
        <Text style={styles.meta}>
          {status.tier === 'paid' ? t('doctorMode.subscription.planPaid') : t('doctorMode.subscription.planFree')}
        </Text>
        {status.pendingServerActivation && (
          <Text style={styles.sub}>{t('doctorMode.subscription.pendingActivation')}</Text>
        )}
        <Text style={styles.sub}>
          {status.tier === 'paid' ? t('doctorMode.subscription.paidIncludes') : t('doctorMode.subscription.freeIncludes')}
        </Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>{t('doctorMode.subscription.paidTitle')}</Text>
        <Text style={styles.sub}>{t('doctorMode.subscription.paidDescription')}</Text>
        {loading ? (
          <ActivityIndicator color={colors.accent} />
        ) : !available ? (
          <Text style={styles.sub}>{t('doctorMode.subscription.unavailable')}</Text>
        ) : packages.length === 0 ? (
          <Text style={styles.sub}>{t('doctorMode.subscription.noOffers')}</Text>
        ) : (
          packages.map((pkg) => {
            const periodKey = periodLabelKey(pkg);
            return (
              <View key={pkg.identifier} style={styles.pkg}>
                {!!pkg.title && <Text style={styles.text}>{pkg.title}</Text>}
                <Text style={styles.price}>
                  {pkg.priceString}
                  {periodKey ? ` ${t(periodKey)}` : ''}
                </Text>
                {!!pkg.description && <Text style={styles.sub}>{pkg.description}</Text>}
                {status.tier !== 'paid' && (
                  <TouchableOpacity
                    style={[styles.btn, busy && { opacity: 0.5 }]}
                    onPress={() => onBuy(pkg)}
                    disabled={busy}
                  >
                    <Text style={styles.btnText}>{t('doctorMode.subscription.subscribe')}</Text>
                  </TouchableOpacity>
                )}
              </View>
            );
          })
        )}
        {!!notice && <Text style={styles.notice}>{notice}</Text>}
      </View>

      <View style={styles.card}>
        {available && (
          <TouchableOpacity style={[styles.btn, busy && { opacity: 0.5 }]} onPress={onRestore} disabled={busy}>
            <Text style={styles.btnText}>{t('doctorMode.subscription.restore')}</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity style={styles.btn} onPress={onManage}>
          <Text style={styles.btnText}>{t('doctorMode.subscription.manage')}</Text>
        </TouchableOpacity>
        <Text style={styles.sub}>{t('doctorMode.subscription.autoRenew', { store: storeName })}</Text>
        <View style={styles.links}>
          <TouchableOpacity onPress={() => openUrl(`${PRIVACY_NOTICE_BASE}/${language}`)}>
            <Text style={styles.link}>{t('doctorMode.subscription.privacy')}</Text>
          </TouchableOpacity>
          {Platform.OS === 'ios' && (
            <TouchableOpacity onPress={() => openUrl(APPLE_STANDARD_EULA)}>
              <Text style={styles.link}>{t('doctorMode.subscription.terms')}</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { flex: 1, padding: 16 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerTitle: { color: colors.text, fontSize: 20, fontWeight: '700', flex: 1, paddingRight: 8 },
  headerAction: { color: colors.sub, fontSize: 15 },
  card: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    marginBottom: 14,
  },
  cardTitle: { color: colors.text, fontSize: 16, fontWeight: '700', marginBottom: 6 },
  meta: { color: colors.sub, fontSize: 13, marginBottom: 4 },
  text: { color: colors.text, fontSize: 14, marginBottom: 4 },
  sub: { color: colors.sub, fontSize: 13, marginBottom: 10, lineHeight: 18, marginTop: 6 },
  price: { color: colors.accent, fontSize: 16, fontWeight: '700', marginBottom: 4 },
  notice: { color: colors.text, fontSize: 13, marginTop: 10, lineHeight: 18 },
  pkg: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 10, marginTop: 6 },
  btn: {
    backgroundColor: colors.accent,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 8,
  },
  btnText: { color: colors.onAccent, fontWeight: '700', fontSize: 14 },
  links: { flexDirection: 'row', gap: 16, marginTop: 8 },
  link: { color: colors.accent, fontSize: 13, textDecorationLine: 'underline' },
});
