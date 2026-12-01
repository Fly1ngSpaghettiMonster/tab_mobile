import { DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { HeaderTitle } from '@/src/components/HeaderTitle';
import { StartupScreen } from '@/src/components/StartupScreen';
import { recoverUnfinishedJourneys, refreshOutdatedStats } from '@/src/db/database';
import { RecordingProvider } from '@/src/recording/RecordingContext';
import { closeLeftoverShareSessions } from '@/src/share/api';
import { colors } from '@/src/theme';

export { ErrorBoundary } from 'expo-router';

// The native splash is hidden by StartupScreen, which takes over from it.
SplashScreen.preventAutoHideAsync();

const theme = {
  ...DefaultTheme,
  colors: { ...DefaultTheme.colors, primary: colors.accent, background: colors.background },
};

export default function RootLayout() {
  const [ready, setReady] = useState(false);
  const [startupShown, setStartupShown] = useState(false);
  const starting = !ready || !startupShown;

  useEffect(() => {
    // Before showing the UI: close any journey left open by a crash or force-stop, and
    // recalculate trips whose stored statistics come from an older version of the formulas.
    recoverUnfinishedJourneys()
      .then(refreshOutdatedStats)
      .catch((e) => console.warn('Recovery failed', e))
      .finally(() => {
        setReady(true);
        // Share links of trips that ended without a clean stop; done in the background (needs network).
        closeLeftoverShareSessions().catch((e) => console.warn('Closing leftover shares failed', e));
      });
  }, []);

  return (
    <View style={styles.root}>
      {/* The app starts underneath the startup screen as soon as recovery is done. */}
      {ready && (
        <ThemeProvider value={theme}>
          <RecordingProvider>
            <Stack
              screenOptions={{
                headerStyle: { backgroundColor: colors.primary },
                headerTintColor: colors.onPrimary,
                headerTitle: (props) => <HeaderTitle {...props} />,
              }}>
              <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
              <Stack.Screen name="trip/[id]" options={{ title: 'Trip' }} />
            </Stack>
          </RecordingProvider>
        </ThemeProvider>
      )}
      {starting && <StartupScreen onShown={() => setStartupShown(true)} />}
      <StatusBar style={starting ? 'dark' : 'light'} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
});
