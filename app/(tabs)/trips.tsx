import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { deleteJourney, getShareSession, listJourneys, type Journey } from '@/src/db/database';
import { formatDuration, km, kmh } from '@/src/geo/stats';
import { useRecording } from '@/src/recording/RecordingContext';
import { closeSession } from '@/src/share/api';
import { uploadTrip } from '@/src/share/upload';
import { colors } from '@/src/theme';
import { formatDateTime } from '@/src/time';

export default function TripsScreen() {
  const router = useRouter();
  const { journeyId: currentId } = useRecording();
  const [upload, setUpload] = useState<{ id: number; text: string } | null>(null);
  const [trips, setTrips] = useState<Journey[]>([]);

  const load = useCallback(() => {
    listJourneys().then(setTrips).catch((e) => console.warn('Failed to load trips', e));
  }, []);

  useFocusEffect(load);

  const remove = async (trip: Journey) => {
    // A trip that can be resumed may still have a working link.
    const session = await getShareSession(trip.id);
    await deleteJourney(trip.id);
    load();
    if (session && session.status !== 'closed') await closeSession(session, 'ended');
  };

  const confirmDelete = (trip: Journey) =>
    Alert.alert('Delete trip?', formatDateTime(trip.startedAtUtc), [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => remove(trip).catch((e) => console.warn('Deleting failed', e)) },
    ]);

  const startUpload = async (trip: Journey) => {
    setUpload({ id: trip.id, text: 'Uploading…' });
    try {
      const r = await uploadTrip(trip.id, (sent, total) => setUpload({ id: trip.id, text: `Uploading ${sent} of ${total}` }));
      const known = r.total - r.inserted - r.rejected;
      const parts = [`${r.inserted} new`, `${known} already on the server`];
      if (r.rejected > 0) parts.push(`${r.rejected} refused (too old or invalid)`);
      Alert.alert('Upload finished', `${r.total} samples: ${parts.join(', ')}.`);
    } catch (e) {
      Alert.alert('Upload failed', `${e instanceof Error ? e.message : String(e)}\n\nYou can try again; nothing is stored twice.`);
    } finally {
      setUpload(null);
    }
  };

  const openMenu = (trip: Journey) => {
    const title = formatDateTime(trip.startedAtUtc);
    if (trip.id === currentId) return Alert.alert(title, 'This trip is paused. Stop it first.');
    if (upload) return Alert.alert(title, 'Please wait until the upload has finished.');
    Alert.alert(title, undefined, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => confirmDelete(trip) },
      { text: 'Upload to server', onPress: () => startUpload(trip) },
    ]);
  };

  return (
    <FlatList
      data={trips}
      keyExtractor={(t) => String(t.id)}
      contentContainerStyle={trips.length === 0 ? styles.emptyContainer : styles.list}
      ListEmptyComponent={<Text style={styles.empty}>No trips yet. Press Record on the map to start one.</Text>}
      renderItem={({ item }) => (
        <Pressable
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          onPress={() => router.push(`/trip/${item.id}`)}
          onLongPress={() => openMenu(item)}>
          <View style={styles.rowHeader}>
            <Text style={styles.title}>{item.name ?? formatDateTime(item.startedAtUtc)}</Text>
            <Text style={styles.duration}>{formatDuration(item.durationSeconds)}</Text>
          </View>
          <Text style={styles.details}>
            {km(item.distanceMeters)} km · avg {kmh(item.avgSpeedMps)} km/h · max {kmh(item.maxSpeedMps)} km/h
          </Text>
          {upload?.id === item.id && <Text style={styles.upload}>{upload.text}</Text>}
        </Pressable>
      )}
    />
  );
}

const styles = StyleSheet.create({
  list: { padding: 12, gap: 8 },
  emptyContainer: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  empty: { color: colors.textMuted, textAlign: 'center' },
  row: {
    backgroundColor: colors.surface,
    borderRadius: 12,
    padding: 14,
    borderLeftWidth: 4,
    borderLeftColor: colors.accent,
  },
  pressed: { opacity: 0.7 },
  rowHeader: { flexDirection: 'row', justifyContent: 'space-between' },
  title: { color: colors.primary, fontWeight: '700', fontSize: 16 },
  duration: { color: colors.text, fontVariant: ['tabular-nums'] },
  upload: { color: colors.accent, marginTop: 4, fontWeight: '600' },
  details: { color: colors.textMuted, marginTop: 4 },
});
