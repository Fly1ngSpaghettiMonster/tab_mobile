import { StyleSheet, Text, View, type ColorValue } from 'react-native';

import { colors } from '@/src/theme';
import { APP_VERSION } from '@/src/version';

// The header has a fixed height, so very large system fonts would be clipped.
const MAX_FONT_SCALE = 1.3;

/** Screen title with the app version right beside it. A long title is cut off; the version never is. */
export function HeaderTitle({ children, tintColor }: { children: string; tintColor?: ColorValue }) {
  return (
    <View style={styles.row}>
      <Text
        role="heading"
        numberOfLines={1}
        maxFontSizeMultiplier={MAX_FONT_SCALE}
        style={[styles.title, { color: tintColor ?? colors.onPrimary }]}>
        {children}
      </Text>
      <Text numberOfLines={1} maxFontSizeMultiplier={MAX_FONT_SCALE} style={styles.version}>
        {APP_VERSION}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  title: { flexShrink: 1, fontSize: 20, fontFamily: 'sans-serif-medium' },
  version: { flexShrink: 0, fontSize: 12, color: colors.onPrimary, opacity: 0.7 },
});
