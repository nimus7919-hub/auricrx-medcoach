import uiI18n from "../i18n";
import { useTranslation as useUILanguage } from "react-i18next";
import React, { useState, useEffect } from 'react';
import {
  View,
  StyleSheet,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
  Dimensions,
  StatusBar,
  Image,
} from 'react-native';
import { WebView } from 'react-native-webview';
import * as FileSystem from 'expo-file-system';
import DynamicText from './DynamicText';
import { buildPdfViewerHtml, PDF_VIEWER_BASE_URL } from './pdfViewerHtml';

interface PDFViewerProps {
  uri: string;
  name: string;
  onClose: () => void;
  theme?: any;
}

const PDFViewer: React.FC<PDFViewerProps> = ({ uri, name, onClose, theme }) => {
  useUILanguage();
  // Default theme if not provided
  const defaultTheme = {
    background: '#1a1a1a',
    text: '#ffffff',
    accent: '#3B82F6',
    border: '#333333',
    statusBarStyle: 'light-content' as const,
  };
  
  const currentTheme = theme || defaultTheme;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pdfSource, setPdfSource] = useState<{ base64?: string; url?: string } | null>(null);

  // Local PDFs (file:// or Android content://) are read as base64 and decoded inside the page;
  // remote PDFs are loaded by URL. A content:// URI is copied to the cache first if it can't be read directly.
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const preparePdfForWebView = async () => {
      try {
        setLoading(true);
        setError(null);
        if (/^https?:\/\//i.test(uri)) {
          if (!cancelled) setPdfSource({ url: uri });
          return;
        }
        let base64: string;
        try {
          base64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
        } catch (readError) {
          const cached = `${FileSystem.cacheDirectory}pdf-view-${Date.now()}.pdf`;
          await FileSystem.copyAsync({ from: uri, to: cached });
          base64 = await FileSystem.readAsStringAsync(cached, { encoding: FileSystem.EncodingType.Base64 });
          FileSystem.deleteAsync(cached, { idempotent: true }).catch(() => {});
        }
        if (!base64) throw new Error('EMPTY_PDF');
        if (!cancelled) setPdfSource({ base64 });
      } catch (err) {
        console.error('Failed to prepare PDF for WebView');
        if (!cancelled) { setError(uiI18n.t("ui.failedToLoadPdfPleaseTryAgain")); setLoading(false); }
      }
    };
    preparePdfForWebView();
    return () => { cancelled = true; };
  }, [uri, reloadKey]);

  const dynamicStyles = StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: currentTheme.background,
    },
    header: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      paddingHorizontal: 20,
      paddingVertical: 15,
      backgroundColor: currentTheme.background,
      borderBottomWidth: 1,
      borderBottomColor: currentTheme.border,
    },
    logoContainer: {
      width: 40,
      height: 40,
      marginRight: 10,
      justifyContent: 'center',
      alignItems: 'center',
    },
    logo: {
      width: 30,
      height: 30,
    },
    headerText: {
      flex: 1,
      fontSize: 16,
      fontWeight: 'bold',
      color: currentTheme.text,
    },
    closeButton: {
      padding: 8,
      borderRadius: 20,
      backgroundColor: currentTheme.accent + '20',
    },
    pdfContainer: {
      flex: 1,
      backgroundColor: currentTheme.background,
    },
    pdf: {
      flex: 1,
      width: Dimensions.get('window').width,
      height: Dimensions.get('window').height - 100,
    },
    loadingContainer: {
      flex: 1,
      justifyContent: 'center',
      alignItems: 'center',
      backgroundColor: currentTheme.background,
    },
    errorContainer: {
      flex: 1,
      justifyContent: 'center',
      alignItems: 'center',
      backgroundColor: currentTheme.background,
      padding: 20,
    },
    errorText: {
      fontSize: 16,
      color: currentTheme.text,
      textAlign: 'center',
      marginBottom: 20,
    },
    retryButton: {
      backgroundColor: currentTheme.accent,
      paddingHorizontal: 20,
      paddingVertical: 10,
      borderRadius: 8,
    },
    retryButtonText: {
      color: 'white',
      fontWeight: 'bold',
    },
  });

  const handleLoadEnd = () => {
    console.log('WebView load ended successfully');
    setLoading(false);
    setError(null);
  };

  const handleError = (error: any) => {
    console.error('PDF WebView Error:', error);
    setError(uiI18n.t("ui.failedToLoadPdfPleaseTryAgain"));
    setLoading(false);
  };

  const handleLoadStart = () => {
    console.log('WebView started loading PDF data URI');
  };

  const handleLoadProgress = (syntheticEvent: any) => {
    const { nativeEvent } = syntheticEvent;
    console.log('WebView loading progress:', nativeEvent.progress);
  };

  const handleRetry = () => {
    setError(null);
    setLoading(true);
    setPdfSource(null);
    setReloadKey(key => key + 1);
  };

  const handleMessage = (event: any) => {
    try {
      const message = JSON.parse(event?.nativeEvent?.data || '{}');
      if (message.type === 'rendered') { setLoading(false); setError(null); }
      if (message.type === 'error') { setError(uiI18n.t("ui.failedToLoadPdfPleaseTryAgain")); setLoading(false); }
    } catch { /* ignore non-JSON messages */ }
  };

  return (
    <View style={dynamicStyles.container}>
      <StatusBar barStyle={currentTheme.statusBarStyle} />
      
      {/* Header with Logo */}
      <View style={dynamicStyles.header}>
        <View style={dynamicStyles.logoContainer}>
          <Image 
            source={require('../../assets/sign in logo.png')} 
            style={dynamicStyles.logo}
            resizeMode="contain"
          />
        </View>
        <DynamicText type="card" style={dynamicStyles.headerText} numberOfLines={1}>
          {name}
        </DynamicText>
        <TouchableOpacity style={dynamicStyles.closeButton} onPress={onClose}>
          <DynamicText type="card" style={{ fontSize: 20, color: currentTheme.text }}>
            ✕
          </DynamicText>
        </TouchableOpacity>
      </View>

      {/* PDF Content */}
      <View style={dynamicStyles.pdfContainer}>
        {loading && (
          <View style={dynamicStyles.loadingContainer}>
            <ActivityIndicator size="large" color={currentTheme.accent} />
            <DynamicText type="card" style={{ marginTop: 10, color: currentTheme.text }}>{uiI18n.t("ui.loadingPdf")}</DynamicText>
          </View>
        )}

        {error ? (
          <View style={dynamicStyles.errorContainer}>
            <DynamicText type="card" style={dynamicStyles.errorText}>
              {error}
            </DynamicText>
            <TouchableOpacity style={dynamicStyles.retryButton} onPress={handleRetry}>
              <DynamicText type="card" style={dynamicStyles.retryButtonText}>{uiI18n.t("common.sanpablo.retry")}</DynamicText>
            </TouchableOpacity>
          </View>
        ) : pdfSource ? (
          <WebView
            testID="pdf-viewer-webview"
            source={{ html: buildPdfViewerHtml({ ...pdfSource, loadingText: uiI18n.t("ui.loadingPdf") }), baseUrl: PDF_VIEWER_BASE_URL }}
            style={dynamicStyles.pdf}
            onLoadStart={handleLoadStart}
            onLoadEnd={handleLoadEnd}
            onLoadProgress={handleLoadProgress}
            onError={handleError}
            javaScriptEnabled={true}
            domStorageEnabled={true}
            startInLoadingState={true}
            scalesPageToFit={true}
            allowsInlineMediaPlayback={true}
            mediaPlaybackRequiresUserAction={false}
            originWhitelist={['*']}
            mixedContentMode="compatibility"
            onMessage={handleMessage}
          />
        ) : (
          <View style={dynamicStyles.loadingContainer}>
            <ActivityIndicator size="large" color={currentTheme.accent} />
            <DynamicText type="card" style={{ marginTop: 10, color: currentTheme.text }}>{uiI18n.t("ui.preparingPdf")}</DynamicText>
          </View>
        )}
      </View>

    </View>
  );
};

export default PDFViewer;
