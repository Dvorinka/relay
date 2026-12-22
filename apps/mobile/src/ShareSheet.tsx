import { File } from "expo-file-system";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ShareIntentFile } from "expo-share-intent";

import { apiGet, apiPost, loadSessionToken } from "./lib/relay";
import { C, display, sans, strong } from "./lib/theme";

const MAX_BYTES = 25 * 1024 * 1024;

type Project = { id: string; name: string; key: string };

type Props = {
  server: string;
  files: ShareIntentFile[];
  text: string | null;
  onDone: (projectId: string | null) => void;
};

// ShareSheet is the Android share-target UI: pick a project, optionally
// caption the content, and the sheet uploads files (base64 JSON transport,
// same as the desktop bridge) and posts one message into the project's
// conversation.
export function ShareSheet({ server, files, text, onDone }: Props) {
  const insets = useSafeAreaInsets();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [caption, setCaption] = useState(text ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const usable = useMemo(
    () => files.filter((f) => !f.size || f.size <= MAX_BYTES),
    [files],
  );
  const skipped = files.length - usable.length;

  useEffect(() => {
    apiGet<{ projects: Project[] }>(server, "/api/projects")
      .then((r) => {
        setProjects(r.projects);
        if (r.projects.length === 1) setProjectId(r.projects[0].id);
      })
      .catch((e: Error) =>
        setError(
          e.message === "auth"
            ? "Open Relay and sign in first — sharing needs your session."
            : "Could not load projects.",
        ),
      );
  }, [server]);

  async function send() {
    if (!projectId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const token = await loadSessionToken();
      if (!token) throw new Error("auth");
      const ids: string[] = [];
      for (const f of usable) {
        const data = await new File(f.path).base64();
        const att = await apiPost<{ id: string }>(
          server,
          `/api/projects/${projectId}/attachments`,
          { name: f.fileName || "shared-file", data },
        );
        ids.push(att.id);
      }
      const body =
        caption.trim() ||
        (usable.length
          ? usable.map((_, i) => `[image ${i + 1}]`).join(" ")
          : "(shared)");
      const conv = await apiGet<{ id: string }>(
        server,
        `/api/projects/${projectId}/conversation`,
      );
      await apiPost(server, `/api/conversations/${conv.id}/messages`, {
        body,
        attachment_ids: ids,
      });
      onDone(projectId);
    } catch (e) {
      setError(
        e instanceof Error && e.message === "auth"
          ? "You are signed out. Open Relay, sign in and share it again."
          : "That did not send. Check your connection and try again.",
      );
      setBusy(false);
    }
  }

  return (
    <View style={[styles.overlay, { paddingTop: insets.top }]}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.sheet}
      >
        <Text style={styles.title}>Share to Relay</Text>

        {usable.length > 0 && (
          <View style={styles.thumbs}>
            {usable.slice(0, 5).map((f, i) =>
              f.mimeType?.startsWith("image/") ? (
                <Image
                  key={i}
                  source={{ uri: f.path }}
                  style={styles.thumb}
                  resizeMode="cover"
                />
              ) : (
                <View key={i} style={[styles.thumb, styles.thumbFile]}>
                  <Text style={styles.thumbFileText} numberOfLines={2}>
                    {f.fileName || "file"}
                  </Text>
                </View>
              ),
            )}
          </View>
        )}
        {skipped > 0 && (
          <Text style={styles.hint}>
            {skipped} file{skipped > 1 ? "s" : ""} over 25 MB left out
          </Text>
        )}

        <TextInput
          style={styles.caption}
          value={caption}
          onChangeText={setCaption}
          placeholder="Add a note"
          placeholderTextColor={C.muted}
          multiline
        />

        {projects === null && !error && (
          <ActivityIndicator color={C.text} style={{ marginVertical: 16 }} />
        )}
        <FlatList
          data={projects ?? []}
          keyExtractor={(p) => p.id}
          style={styles.list}
          renderItem={({ item }) => (
            <Pressable
              style={[
                styles.project,
                item.id === projectId && styles.projectActive,
              ]}
              onPress={() => setProjectId(item.id)}
            >
              <Text style={styles.projectKey}>{item.key}</Text>
              <Text style={styles.projectName} numberOfLines={1}>
                {item.name}
              </Text>
            </Pressable>
          )}
        />

        {error && <Text style={styles.error}>{error}</Text>}

        <View style={styles.row}>
          <Pressable
            style={styles.btnGhost}
            onPress={() => onDone(null)}
            disabled={busy}
          >
            <Text style={styles.btnGhostText}>Cancel</Text>
          </Pressable>
          <Pressable
            style={[styles.btn, (!projectId || busy) && { opacity: 0.4 }]}
            onPress={send}
            disabled={!projectId || busy}
          >
            {busy ? (
              <ActivityIndicator color={C.on} />
            ) : (
              <Text style={styles.btnText}>Send</Text>
            )}
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: C.bg,
    justifyContent: "flex-end",
  },
  sheet: {
    backgroundColor: C.surface,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    padding: 18,
    maxHeight: "82%",
    borderWidth: 1,
    borderColor: C.border,
  },
  title: {
    color: C.text,
    ...display,
    fontSize: 22,
    marginBottom: 12,
  },
  thumbs: { flexDirection: "row", gap: 8, marginBottom: 10 },
  thumb: { width: 56, height: 56, borderRadius: 8, backgroundColor: C.border },
  thumbFile: { alignItems: "center", justifyContent: "center", padding: 4 },
  thumbFileText: { color: C.muted, ...sans, fontSize: 11, textAlign: "center" },
  hint: { ...sans, color: C.muted, fontSize: 14, marginBottom: 8 },
  caption: {
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 10,
    color: C.text,
    paddingHorizontal: 12,
    paddingVertical: 8,
    ...sans,
    fontSize: 16,
    minHeight: 40,
    maxHeight: 90,
    marginBottom: 10,
  },
  list: { maxHeight: 180, marginBottom: 8 },
  project: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 8,
  },
  projectActive: { backgroundColor: C.border },
  projectKey: {
    ...strong,
    color: C.muted,
    fontSize: 14,
    width: 48,
  },
  projectName: { ...sans, color: C.text, fontSize: 16, flex: 1 },
  error: { ...sans, color: C.bad, fontSize: 15, marginBottom: 8 },
  row: { flexDirection: "row", gap: 10, justifyContent: "flex-end" },
  btnGhost: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: C.border,
  },
  btnGhostText: { ...strong, color: C.text, fontSize: 16 },
  btn: {
    paddingHorizontal: 22,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: C.text,
    minWidth: 84,
    alignItems: "center",
  },
  btnText: { ...strong, color: C.on, fontSize: 16 },
});
