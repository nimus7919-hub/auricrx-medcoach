import Modal from './BackModal';
import { useTranslation } from 'react-i18next';
import { gold as GOLD } from '../theme/colors';
import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Dimensions } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { BlurView } from 'expo-blur';
import { useWallpaper } from '../contexts/WallpaperContext';

const { width: SCREEN_WIDTH } = Dimensions.get('window');

interface StoreUpdateModalProps {
  visible: boolean;
  /** When true the popup cannot be dismissed (installed build below minSupportedBuild). */
  required: boolean;
  onUpdate: () => void;
  onLater: () => void;
}

/**
 * "Update available" popup, styled like SubscriptionExpiredModal (navy card, gold frame).
 * No icons.
 */
export default function StoreUpdateModal({ visible, required, onUpdate, onLater }: StoreUpdateModalProps) {
  const { t } = useTranslation();
  const { getCardBackgroundColor, getCardTextColor } = useWallpaper();

  return (
    <Modal
      transparent
      visible={visible}
      animationType="fade"
      onRequestClose={required ? () => {} : onLater}
    >
      <View style={styles.overlay}>
        <BlurView intensity={20} style={styles.blurContainer}>
          <View style={styles.alertContainer} testID="store-update-modal">
            <LinearGradient
              colors={[GOLD.a200, GOLD.y400, GOLD.a500]}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={styles.goldBackground}
            />
            <View style={[styles.innerContainer, { backgroundColor: getCardBackgroundColor() }]}>
              <Text style={[styles.title, { color: getCardTextColor() }]} accessibilityRole="header">
                {t('storeUpdate.title')}
              </Text>
              <Text style={[styles.message, { color: getCardTextColor(), opacity: 0.9 }]}>
                {required ? t('storeUpdate.requiredMessage') : t('storeUpdate.message')}
              </Text>
              <View style={styles.buttonContainer}>
                <TouchableOpacity
                  style={styles.button}
                  onPress={onUpdate}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel={t('storeUpdate.updateButton')}
                  testID="store-update-button"
                >
                  <LinearGradient
                    colors={[GOLD.a300, GOLD.y400, GOLD.a500]}
                    start={{ x: 0, y: 0 }}
                    end={{ x: 1, y: 1 }}
                    style={styles.buttonGradient}
                  >
                    <Text style={styles.buttonText}>{t('storeUpdate.updateButton')}</Text>
                  </LinearGradient>
                </TouchableOpacity>

                {!required && (
                  <TouchableOpacity
                    style={[styles.dismissButton, { borderColor: getCardTextColor() + '40' }]}
                    onPress={onLater}
                    activeOpacity={0.7}
                    accessibilityRole="button"
                    accessibilityLabel={t('storeUpdate.laterButton')}
                    testID="store-update-later"
                  >
                    <Text style={[styles.dismissButtonText, { color: getCardTextColor() }]}>
                      {t('storeUpdate.laterButton')}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            </View>
          </View>
        </BlurView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.8)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  blurContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    width: '100%',
  },
  alertContainer: {
    width: SCREEN_WIDTH * 0.85,
    borderRadius: 20,
    overflow: 'hidden',
    shadowColor: GOLD.a400,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.3,
    shadowRadius: 16,
    elevation: 20,
  },
  goldBackground: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: 20,
  },
  innerContainer: {
    margin: 2,
    borderRadius: 18,
    padding: 24,
    alignItems: 'center',
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    textAlign: 'center',
    marginBottom: 16,
  },
  message: {
    fontSize: 15,
    textAlign: 'center',
    lineHeight: 22,
    marginBottom: 24,
    paddingHorizontal: 8,
  },
  buttonContainer: {
    width: '100%',
    gap: 12,
  },
  button: {
    width: '100%',
    borderRadius: 12,
    overflow: 'hidden',
    shadowColor: GOLD.a400,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 8,
    elevation: 8,
  },
  buttonGradient: {
    paddingVertical: 14,
    paddingHorizontal: 24,
    alignItems: 'center',
  },
  buttonText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#0b0b0b',
  },
  dismissButton: {
    paddingVertical: 12,
    paddingHorizontal: 24,
    borderRadius: 12,
    borderWidth: 1.5,
    alignItems: 'center',
  },
  dismissButtonText: {
    fontSize: 14,
    fontWeight: '500',
  },
});
