import * as SplashScreen from 'expo-splash-screen';
import { useEffect, useRef, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';

import { colors } from '@/src/theme';
import { APP_VERSION } from '@/src/version';

const MIN_VISIBLE_MS = 1_500;
// The native splash fades out over this screen; only the version text appears during the fade.
const NATIVE_FADE_MS = 200;
// Do not keep the native splash longer than this when the logo does not load.
const LOGO_TIMEOUT_MS = 1_000;
// Same as the native splash: "imageWidth" of expo-splash-screen in app.json.
const LOGO_SIZE = 240;

SplashScreen.setOptions({ duration: NATIVE_FADE_MS });

/**
 * Continues the static native splash screen and adds the app version. The native splash is hidden
 * once this screen is laid out with its logo; onShown is called when it was visible long enough.
 */
export function StartupScreen({ onShown }: { onShown: () => void }) {
  const [laidOut, setLaidOut] = useState(false);
  const [logoDone, setLogoDone] = useState(false);
  const onShownRef = useRef(onShown);
  const visible = laidOut && logoDone;

  useEffect(() => {
    onShownRef.current = onShown;
  }, [onShown]);

  useEffect(() => {
    const timer = setTimeout(() => setLogoDone(true), LOGO_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!visible) return;
    SplashScreen.hide();
    const timer = setTimeout(() => onShownRef.current(), NATIVE_FADE_MS + MIN_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [visible]);

  return (
    <View style={styles.container} onLayout={() => setLaidOut(true)}>
      <Image
        source={require('../../assets/images/splash-icon.png')}
        style={styles.logo}
        fadeDuration={0}
        onLoadEnd={() => setLogoDone(true)}
      />
      <Text style={styles.version}>{APP_VERSION}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.background,
  },
  logo: { width: LOGO_SIZE, height: LOGO_SIZE },
  // Out of the layout flow, so the logo stays exactly in the centre like in the native splash.
  // The logo file has wide transparent margins: the visible logo ends about 45 dp below the centre.
  version: {
    position: 'absolute',
    top: '50%',
    left: 0,
    right: 0,
    marginTop: 72,
    textAlign: 'center',
    fontSize: 14,
    color: colors.textMuted,
  },
});
