import React from 'react';
import Modal from './BackModal';
import PremiumUpgradeScreen from '../screens/PremiumUpgradeScreen';
import { PremiumEntitlement } from '../services/premiumEntitlementService';

interface StorePaywallModalProps {
  visible: boolean;
  onClose: () => void;
  onSuccess?: () => void | Promise<void>;
  entitlement?: PremiumEntitlement;
}

const DEFAULT_ENTITLEMENT: PremiumEntitlement = {
  hasPremiumAccess: false,
  isInTrial: false,
  trialDaysRemaining: 0,
  isPremium: false,
};

/**
 * Native store-billed paywall modal (Google Play Billing / Apple In-App Purchase via RevenueCat).
 * Replaces the in-app Stripe checkout flow on Android and iOS.
 */
export default function StorePaywallModal({
  visible,
  onClose,
  onSuccess,
  entitlement = DEFAULT_ENTITLEMENT,
}: StorePaywallModalProps) {
  if (!visible) return null;
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <PremiumUpgradeScreen
        onClose={onClose}
        onSuccess={onSuccess}
        entitlement={entitlement}
        feature="general"
      />
    </Modal>
  );
}
