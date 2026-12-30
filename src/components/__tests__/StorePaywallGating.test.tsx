import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';
import PremiumUpgradeScreen from '../../screens/PremiumUpgradeScreen';
import * as rcService from '../../services/revenueCatService';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'es' },
  }),
}));

jest.mock('../../contexts/WallpaperContext', () => ({
  useWallpaper: () => ({
    getCardBackgroundColor: () => '#141927',
    getCardBorderColor: () => '#D4AF37',
    getCardTextColor: () => '#FFFFFF',
  }),
}));

jest.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children }: any) => children,
}));

jest.mock('../../components/ModalScreenHeader', () => {
  const React = require('react');
  const { View, Text } = require('react-native');
  return ({ title }: { title: string }) => React.createElement(View, null, React.createElement(Text, null, title));
});

jest.mock('../../components/DynamicText', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return ({ children, ...props }: any) => React.createElement(Text, props, children);
});

jest.mock('../../services/legalService', () => ({
  loadTermsText: jest.fn().mockResolvedValue('Terms text'),
  loadPrivacyText: jest.fn().mockResolvedValue('Privacy text'),
}));

const freeEntitlement = {
  hasPremiumAccess: false,
  isInTrial: false,
  trialDaysRemaining: 0,
  isPremium: false,
};

describe('PremiumUpgradeScreen paywall gating', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('hides purchase buttons and shows free-tier fallback when RevenueCat keys are missing', async () => {
    jest.spyOn(rcService, 'isRevenueCatConfigured').mockReturnValue(false);
    jest.spyOn(rcService, 'getOfferingsPackages').mockResolvedValue({
      configured: false,
      monthly: null,
      annual: null,
      allPackages: [],
    });

    const onClose = jest.fn();
    await render(<PremiumUpgradeScreen onClose={onClose} entitlement={freeEntitlement} />);

    await waitFor(() => {
      expect(screen.getByTestId('paywall-store-unavailable')).toBeTruthy();
    });

    expect(screen.queryByTestId('paywall-subscribe-button')).toBeNull();
    expect(screen.queryByTestId('paywall-restore-button')).toBeNull();
    expect(screen.getByTestId('paywall-continue-free')).toBeTruthy();
    expect(screen.getByTestId('paywall-disclosure')).toBeTruthy();

    fireEvent.press(screen.getByTestId('paywall-continue-free'));
    expect(onClose).toHaveBeenCalled();
  });

  it('renders store-supplied prices, restore purchases, and manage subscription when configured', async () => {
    const monthlyPkg: any = {
      identifier: '$rc_monthly',
      packageType: 'MONTHLY',
      product: { identifier: 'auricrx_premium_monthly', priceString: '$99.00' },
    };
    const annualPkg: any = {
      identifier: '$rc_annual',
      packageType: 'ANNUAL',
      product: { identifier: 'auricrx_premium_annual', priceString: '$899.00' },
    };

    jest.spyOn(rcService, 'isRevenueCatConfigured').mockReturnValue(true);
    jest.spyOn(rcService, 'getOfferingsPackages').mockResolvedValue({
      configured: true,
      monthly: monthlyPkg,
      annual: annualPkg,
      allPackages: [monthlyPkg, annualPkg],
    });
    const purchaseSpy = jest.spyOn(rcService, 'purchasePackage').mockResolvedValue({ ok: true, isPremium: true });
    const restoreSpy = jest.spyOn(rcService, 'restorePurchases').mockResolvedValue({ ok: true, isPremium: false });
    const manageSpy = jest.spyOn(rcService, 'openManageSubscription').mockResolvedValue(true);

    const onSuccess = jest.fn();
    const onClose = jest.fn();
    await render(<PremiumUpgradeScreen onClose={onClose} onSuccess={onSuccess} entitlement={freeEntitlement} />);

    await waitFor(() => {
      expect(screen.getByTestId('paywall-packages')).toBeTruthy();
    });

    // Store-supplied prices are rendered (no hardcoded prices)
    expect(screen.getAllByText(/\$99\.00/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/\$899\.00/).length).toBeGreaterThan(0);

    // Select monthly and subscribe
    await fireEvent.press(screen.getByTestId('paywall-plan-monthly'));
    await fireEvent.press(screen.getByTestId('paywall-subscribe-button'));

    await waitFor(() => {
      expect(purchaseSpy).toHaveBeenCalledWith(monthlyPkg);
      expect(onSuccess).toHaveBeenCalled();
    });

    // Restore purchases & Manage subscription are wired
    await fireEvent.press(screen.getByTestId('paywall-restore-button'));
    await waitFor(() => expect(restoreSpy).toHaveBeenCalled());

    await fireEvent.press(screen.getByTestId('paywall-manage-subscription'));
    await waitFor(() => expect(manageSpy).toHaveBeenCalled());
  });
});
