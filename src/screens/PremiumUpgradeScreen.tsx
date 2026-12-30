import React, { useEffect, useMemo, useState } from 'react';
import {
  View,
  ScrollView,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
  Platform,
  Modal,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import { LinearGradient } from 'expo-linear-gradient';
import type { PurchasesPackage } from 'react-native-purchases';
import DynamicText from '../components/DynamicText';
import ModalScreenHeader from '../components/ModalScreenHeader';
import { FAB_SCROLL_PADDING } from '../layout/fabLayout';
import { useWallpaper } from '../contexts/WallpaperContext';
import { goldGradient } from '../theme/colors';
import { PremiumEntitlement } from '../services/premiumEntitlementService';
import {
  getOfferingsPackages,
  isRevenueCatConfigured,
  openManageSubscription,
  purchasePackage,
  restorePurchases,
} from '../services/revenueCatService';
import { loadPrivacyText, loadTermsText } from '../services/legalService';

interface PremiumUpgradeScreenProps {
  onClose: () => void;
  entitlement: PremiumEntitlement;
  feature?: 'familyCircle' | 'pharmacy' | 'lab' | 'general';
  onSuccess?: () => void | Promise<void>;
}

const NAVY_BG = '#0d1019';
const NAVY_CARD = '#141927';
const GOLD_BORDER = '#D4AF37';
const GOLD_SOFT = 'rgba(212, 175, 55, 0.16)';

export default function PremiumUpgradeScreen({
  onClose,
  entitlement,
  feature = 'general',
  onSuccess,
}: PremiumUpgradeScreenProps) {
  const { t, i18n } = useTranslation();
  const { getCardBackgroundColor, getCardBorderColor, getCardTextColor } = useWallpaper();

  const [loadingPlans, setLoadingPlans] = useState(true);
  const [busy, setBusy] = useState(false);
  const [configured, setConfigured] = useState<boolean>(() => isRevenueCatConfigured());
  const [monthlyPkg, setMonthlyPkg] = useState<PurchasesPackage | null>(null);
  const [annualPkg, setAnnualPkg] = useState<PurchasesPackage | null>(null);
  const [selectedPlan, setSelectedPlan] = useState<'monthly' | 'annual'>('annual');

  const [legalVisible, setLegalVisible] = useState(false);
  const [legalTitle, setLegalTitle] = useState('');
  const [legalBody, setLegalBody] = useState('');
  const [legalLoading, setLegalLoading] = useState(false);

  const isIos = Platform.OS === 'ios';
  const storeName = isIos ? t('subscription.paywall.storeIos') : t('subscription.paywall.storeAndroid');
  const cancelPath = isIos
    ? t('subscription.paywall.cancelPathIos')
    : t('subscription.paywall.cancelPathAndroid');

  useEffect(() => {
    let active = true;
    (async () => {
      setLoadingPlans(true);
      try {
        const result = await getOfferingsPackages();
        if (!active) return;
        setConfigured(result.configured);
        setMonthlyPkg(result.monthly);
        setAnnualPkg(result.annual);
        if (result.annual) {
          setSelectedPlan('annual');
        } else if (result.monthly) {
          setSelectedPlan('monthly');
        }
      } finally {
        if (active) setLoadingPlans(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const selectedPackage = useMemo(() => {
    if (selectedPlan === 'annual' && annualPkg) return annualPkg;
    if (selectedPlan === 'monthly' && monthlyPkg) return monthlyPkg;
    return annualPkg || monthlyPkg || null;
  }, [selectedPlan, annualPkg, monthlyPkg]);

  const selectedPriceString = selectedPackage?.product?.priceString || '';
  const selectedPeriodLabel =
    selectedPackage && selectedPackage === annualPkg
      ? t('subscription.paywall.periodYear')
      : t('subscription.paywall.periodMonth');

  const handlePurchase = async () => {
    if (!selectedPackage || busy) return;
    setBusy(true);
    try {
      const result = await purchasePackage(selectedPackage);
      if (result.cancelled) {
        return;
      }
      if (result.ok && result.isPremium) {
        await onSuccess?.();
        Alert.alert(
          t('subscription.paywall.purchaseSuccessTitle'),
          t('subscription.paywall.purchaseSuccessBody')
        );
        onClose();
        return;
      }
      Alert.alert(t('common.error'), t('subscription.paywall.purchaseErrorBody'));
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await restorePurchases();
      if (!result.ok) {
        Alert.alert(t('common.error'), t('subscription.paywall.restoreErrorBody'));
        return;
      }
      if (result.isPremium) {
        await onSuccess?.();
        Alert.alert(
          t('subscription.paywall.restoreSuccessTitle'),
          t('subscription.paywall.restoreSuccessBody')
        );
        onClose();
      } else {
        Alert.alert(
          t('subscription.paywall.restoreNoneTitle'),
          t('subscription.paywall.restoreNoneBody', { store: storeName })
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handleManageSubscription = async () => {
    await openManageSubscription();
  };

  const handleOpenLegal = async (kind: 'terms' | 'privacy') => {
    const lang = (i18n.language || 'es').startsWith('en') ? 'en' : 'es';
    setLegalVisible(true);
    setLegalLoading(true);
    setLegalTitle(kind === 'terms' ? t('subscription.terms') : t('subscription.privacyNotice'));
    setLegalBody('');
    try {
      const text = kind === 'terms' ? await loadTermsText(lang) : await loadPrivacyText(lang);
      setLegalBody(text);
    } catch {
      setLegalBody(t('ui.unableToLoadLegalDocumentPleaseTryAgainLater'));
    } finally {
      setLegalLoading(false);
    }
  };

  const hasPackages = Boolean(monthlyPkg || annualPkg);

  return (
    <View style={[styles.container, { backgroundColor: NAVY_BG }]}>
      <ModalScreenHeader
        title={t('premiumUpgrade.title')}
        onClose={onClose}
        backgroundColor={NAVY_CARD}
        borderBottomColor="rgba(212, 175, 55, 0.3)"
      />

      <ScrollView
        style={styles.content}
        contentContainerStyle={[styles.contentContainer, { paddingBottom: FAB_SCROLL_PADDING }]}
      >
        <View style={styles.heroSection}>
          <DynamicText type="card" style={styles.heroTitle}>
            {t('subscription.proTitle')}
          </DynamicText>
          <DynamicText type="card" style={styles.heroSubtitle}>
            {feature !== 'general'
              ? t(`premiumUpgrade.${feature}.heroSubtitle`, { defaultValue: t('subscription.includes') })
              : t('subscription.includes')}
          </DynamicText>
        </View>

        {entitlement.isInTrial && (
          <View style={styles.statusBanner}>
            <DynamicText type="card" style={styles.statusBannerText}>
              {t('premiumUpgrade.trialRemaining', { days: entitlement.trialDaysRemaining })}
            </DynamicText>
          </View>
        )}

        {!entitlement.isInTrial && entitlement.trialStartDate && (
          <View style={styles.statusBanner}>
            <DynamicText type="card" style={styles.statusBannerText}>
              {t('premiumUpgrade.trialEnded')}
            </DynamicText>
          </View>
        )}

        {!configured ? (
          <View style={styles.unavailableCard} testID="paywall-store-unavailable">
            <DynamicText type="card" style={styles.unavailableTitle}>
              {t('subscription.paywall.storeUnavailableTitle')}
            </DynamicText>
            <DynamicText type="card" style={styles.unavailableBody}>
              {t('subscription.paywall.storeUnavailableBody')}
            </DynamicText>
          </View>
        ) : loadingPlans ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator size="small" color={GOLD_BORDER} />
            <DynamicText type="card" style={styles.loadingText}>
              {t('subscription.paywall.loadingPlans', { store: storeName })}
            </DynamicText>
          </View>
        ) : hasPackages ? (
          <View style={styles.plansSection} testID="paywall-packages">
            <DynamicText type="card" style={styles.sectionLabel}>
              {t('subscription.paywall.choosePlan')}
            </DynamicText>

            <View style={styles.planRow}>
              {monthlyPkg && (
                <TouchableOpacity
                  testID="paywall-plan-monthly"
                  style={[
                    styles.planCard,
                    selectedPackage === monthlyPkg && styles.planCardSelected,
                  ]}
                  onPress={() => setSelectedPlan('monthly')}
                  activeOpacity={0.85}
                >
                  <DynamicText type="card" style={styles.planTitle}>
                    {t('subscription.paywall.monthlyTitle')}
                  </DynamicText>
                  <DynamicText type="card" style={styles.planPrice}>
                    {t('subscription.paywall.perMonth', { price: monthlyPkg.product.priceString })}
                  </DynamicText>
                </TouchableOpacity>
              )}

              {annualPkg && (
                <TouchableOpacity
                  testID="paywall-plan-annual"
                  style={[
                    styles.planCard,
                    selectedPackage === annualPkg && styles.planCardSelected,
                  ]}
                  onPress={() => setSelectedPlan('annual')}
                  activeOpacity={0.85}
                >
                  <DynamicText type="card" style={styles.planTitle}>
                    {t('subscription.paywall.annualTitle')}
                  </DynamicText>
                  <DynamicText type="card" style={styles.planPrice}>
                    {t('subscription.paywall.perYear', { price: annualPkg.product.priceString })}
                  </DynamicText>
                </TouchableOpacity>
              )}
            </View>

            <TouchableOpacity
              testID="paywall-subscribe-button"
              style={styles.subscribeButton}
              onPress={handlePurchase}
              disabled={busy || !selectedPackage}
              activeOpacity={0.85}
            >
              <LinearGradient
                colors={goldGradient}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
                style={styles.subscribeButtonGradient}
              >
                <DynamicText type="button" style={styles.subscribeButtonText}>
                  {busy
                    ? t('subscription.paywall.processing')
                    : selectedPriceString
                      ? t('subscription.paywall.subscribeButton', { price: selectedPriceString })
                      : t('subscription.paywall.subscribeGeneric')}
                </DynamicText>
              </LinearGradient>
            </TouchableOpacity>
          </View>
        ) : (
          <View style={styles.unavailableCard} testID="paywall-no-offerings">
            <DynamicText type="card" style={styles.unavailableBody}>
              {t('subscription.paywall.noOfferingsBody', { store: storeName })}
            </DynamicText>
          </View>
        )}

        <View
          style={[
            styles.freeCard,
            { backgroundColor: getCardBackgroundColor() || NAVY_CARD, borderColor: getCardBorderColor() || 'rgba(212,175,55,0.25)' },
          ]}
        >
          <DynamicText type="card" style={[styles.freeTitle, { color: getCardTextColor() || '#F5E6B3' }]}>
            {t('subscription.continueFree')}
          </DynamicText>
          <DynamicText type="card" style={[styles.freeText, { color: getCardTextColor() || '#D1D5DB' }]}>
            {t('subscription.freeForever')}
          </DynamicText>
        </View>

        <TouchableOpacity style={styles.continueFreeButton} onPress={onClose} testID="paywall-continue-free">
          <DynamicText type="card" style={styles.continueFreeButtonText}>
            {t('subscription.continueFree')}
          </DynamicText>
        </TouchableOpacity>

        {/* Store billing & auto-renewal disclosure (required by Google Play and Apple App Store) */}
        <View style={styles.disclosureCard} testID="paywall-disclosure">
          <DynamicText type="card" style={styles.disclosureTitle}>
            {t('subscription.paywall.disclosureTitle')}
          </DynamicText>
          <DynamicText type="card" style={styles.disclosureText}>
            {selectedPriceString
              ? t('subscription.paywall.disclosureAutoRenew', {
                  store: storeName,
                  price: selectedPriceString,
                  period: selectedPeriodLabel,
                })
              : t('subscription.paywall.disclosureAutoRenewNoPrice', { store: storeName })}
          </DynamicText>
          <DynamicText type="card" style={styles.disclosureText}>
            {t('subscription.paywall.disclosureCancel', { cancelPath })}
          </DynamicText>
          <DynamicText type="card" style={styles.disclosureText}>
            {t('subscription.paywall.disclosureNoMedical')}
          </DynamicText>
        </View>

        <View style={styles.linksRow}>
          <TouchableOpacity onPress={() => handleOpenLegal('terms')} testID="paywall-terms-link">
            <DynamicText type="card" style={styles.linkText}>
              {t('subscription.terms')}
            </DynamicText>
          </TouchableOpacity>
          <DynamicText type="card" style={styles.linkSeparator}>•</DynamicText>
          <TouchableOpacity onPress={() => handleOpenLegal('privacy')} testID="paywall-privacy-link">
            <DynamicText type="card" style={styles.linkText}>
              {t('subscription.privacyNotice')}
            </DynamicText>
          </TouchableOpacity>
          {configured && (
            <>
              <DynamicText type="card" style={styles.linkSeparator}>•</DynamicText>
              <TouchableOpacity onPress={handleRestore} disabled={busy} testID="paywall-restore-button">
                <DynamicText type="card" style={styles.linkText}>
                  {t('subscription.restorePurchases')}
                </DynamicText>
              </TouchableOpacity>
            </>
          )}
        </View>

        <TouchableOpacity
          style={styles.manageButton}
          onPress={handleManageSubscription}
          testID="paywall-manage-subscription"
        >
          <DynamicText type="card" style={styles.manageButtonText}>
            {t('subscription.paywall.manageSubscription')}
          </DynamicText>
        </TouchableOpacity>
      </ScrollView>

      <Modal visible={legalVisible} animationType="slide" onRequestClose={() => setLegalVisible(false)}>
        <View style={[styles.container, { backgroundColor: NAVY_BG }]}>
          <ModalScreenHeader
            title={legalTitle}
            onClose={() => setLegalVisible(false)}
            backgroundColor={NAVY_CARD}
            borderBottomColor="rgba(212, 175, 55, 0.3)"
          />
          <ScrollView style={styles.content} contentContainerStyle={styles.legalContainer}>
            {legalLoading ? (
              <ActivityIndicator size="small" color={GOLD_BORDER} />
            ) : (
              <DynamicText type="card" style={styles.legalText}>
                {legalBody}
              </DynamicText>
            )}
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { flex: 1 },
  contentContainer: { padding: 16, paddingBottom: 32 },
  heroSection: { alignItems: 'center', marginBottom: 20, paddingVertical: 14 },
  heroTitle: {
    fontSize: 26,
    fontFamily: 'Inter_700Bold',
    color: '#F5E6B3',
    textAlign: 'center',
    marginBottom: 8,
  },
  heroSubtitle: {
    fontSize: 14,
    fontFamily: 'Inter_400Regular',
    color: '#D1D5DB',
    textAlign: 'center',
    lineHeight: 20,
  },
  statusBanner: {
    backgroundColor: GOLD_SOFT,
    borderColor: GOLD_BORDER,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    marginBottom: 16,
  },
  statusBannerText: {
    color: '#F5E6B3',
    fontSize: 13,
    fontFamily: 'Inter_600SemiBold',
    textAlign: 'center',
  },
  plansSection: { marginBottom: 16 },
  sectionLabel: {
    fontSize: 15,
    fontFamily: 'Inter_600SemiBold',
    color: '#F5E6B3',
    marginBottom: 10,
  },
  planRow: {
    flexDirection: 'row',
    gap: 12,
    marginBottom: 16,
  },
  planCard: {
    flex: 1,
    backgroundColor: NAVY_CARD,
    borderColor: 'rgba(212, 175, 55, 0.3)',
    borderWidth: 1.5,
    borderRadius: 14,
    padding: 14,
    alignItems: 'center',
  },
  planCardSelected: {
    borderColor: GOLD_BORDER,
    backgroundColor: GOLD_SOFT,
  },
  planTitle: {
    fontSize: 15,
    fontFamily: 'Inter_700Bold',
    color: '#FFFFFF',
    marginBottom: 6,
  },
  planPrice: {
    fontSize: 14,
    fontFamily: 'Inter_600SemiBold',
    color: '#F5E6B3',
    textAlign: 'center',
  },
  subscribeButton: {
    borderRadius: 14,
    overflow: 'hidden',
    marginBottom: 8,
  },
  subscribeButtonGradient: {
    paddingVertical: 15,
    paddingHorizontal: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  subscribeButtonText: {
    color: '#0d1019',
    fontSize: 16,
    fontFamily: 'Inter_700Bold',
  },
  loadingBox: {
    backgroundColor: NAVY_CARD,
    borderRadius: 14,
    padding: 20,
    alignItems: 'center',
    marginBottom: 16,
    borderWidth: 1,
    borderColor: 'rgba(212, 175, 55, 0.25)',
  },
  loadingText: {
    color: '#D1D5DB',
    fontSize: 13,
    marginTop: 8,
  },
  unavailableCard: {
    backgroundColor: NAVY_CARD,
    borderColor: 'rgba(212, 175, 55, 0.3)',
    borderWidth: 1,
    borderRadius: 14,
    padding: 16,
    marginBottom: 16,
  },
  unavailableTitle: {
    color: '#F5E6B3',
    fontSize: 15,
    fontFamily: 'Inter_700Bold',
    marginBottom: 6,
  },
  unavailableBody: {
    color: '#D1D5DB',
    fontSize: 13,
    lineHeight: 19,
  },
  freeCard: {
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
    marginBottom: 14,
  },
  freeTitle: {
    fontSize: 14,
    fontFamily: 'Inter_700Bold',
    marginBottom: 4,
  },
  freeText: {
    fontSize: 13,
    lineHeight: 19,
  },
  continueFreeButton: {
    paddingVertical: 12,
    alignItems: 'center',
    marginBottom: 16,
  },
  continueFreeButtonText: {
    color: '#F5E6B3',
    fontSize: 14,
    fontFamily: 'Inter_600SemiBold',
  },
  disclosureCard: {
    backgroundColor: NAVY_CARD,
    borderColor: 'rgba(212, 175, 55, 0.2)',
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    marginBottom: 16,
  },
  disclosureTitle: {
    color: '#F5E6B3',
    fontSize: 13,
    fontFamily: 'Inter_700Bold',
    marginBottom: 6,
  },
  disclosureText: {
    color: '#9CA3AF',
    fontSize: 12,
    lineHeight: 17,
    marginBottom: 6,
  },
  linksRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 8,
    marginBottom: 12,
  },
  linkText: {
    color: '#F5E6B3',
    fontSize: 13,
    fontFamily: 'Inter_600SemiBold',
    textDecorationLine: 'underline',
  },
  linkSeparator: {
    color: '#9CA3AF',
    fontSize: 13,
  },
  manageButton: {
    alignItems: 'center',
    paddingVertical: 10,
  },
  manageButtonText: {
    color: '#D1D5DB',
    fontSize: 13,
    fontFamily: 'Inter_600SemiBold',
    textDecorationLine: 'underline',
  },
  legalContainer: {
    padding: 16,
    paddingBottom: 40,
  },
  legalText: {
    color: '#E5E7EB',
    fontSize: 13,
    lineHeight: 20,
  },
});
