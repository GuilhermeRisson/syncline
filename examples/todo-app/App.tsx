import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import * as SQLite from "expo-sqlite";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  ExpoSqliteStorage,
  HttpTransport,
  SyncClient,
  type Transport,
} from "@synclinejs/client";

/*
 * App de exemplo do syncline: uma lista de tarefas que funciona offline.
 *
 * - Tudo é gravado primeiro no SQLite do celular (write/remove).
 * - "Sincronizar" faz push da outbox e pull do servidor.
 * - "Simular offline" faz a rede falhar, para ver a fila crescer e depois
 *   sincronizar quando voltar.
 *
 * Servidor: examples/server, na porta 3000 da mesma máquina que roda o Expo.
 */

const SERVER_PORT = 3000;
const AUTO_SYNC_MS = 15_000;

/** Descobre o IP da máquina de desenvolvimento a partir do endereço do Metro. */
function serverUrl(): string {
  const host = Constants.expoConfig?.hostUri?.split(":")[0] ?? "localhost";
  return `http://${host}:${SERVER_PORT}`;
}

/** Transport com um "interruptor" de rede, para simular offline no app. */
class ToggleTransport implements Transport {
  offline = false;
  constructor(private readonly inner: Transport) {}

  push(req: Parameters<Transport["push"]>[0]) {
    if (this.offline) return Promise.reject(new Error("offline (simulado)"));
    return this.inner.push(req);
  }

  pull(since: number, limit: number) {
    if (this.offline) return Promise.reject(new Error("offline (simulado)"));
    return this.inner.pull(since, limit);
  }
}

interface Task {
  id: string;
  title: string;
  done: boolean;
}

interface Sync {
  client: SyncClient;
  storage: ExpoSqliteStorage;
  network: ToggleTransport;
}

/** Abre o banco local e monta o SyncClient uma vez só. */
async function setupSync(): Promise<Sync> {
  const db = await SQLite.openDatabaseAsync("syncline-todo.db");
  const storage = await ExpoSqliteStorage.open(db);

  // id fixo deste aparelho, guardado no próprio banco
  let deviceId = await storage.getMeta("deviceId");
  if (!deviceId) {
    deviceId = Crypto.randomUUID();
    await storage.setMeta("deviceId", deviceId);
  }

  const network = new ToggleTransport(new HttpTransport(serverUrl()));
  const client = new SyncClient({
    clientId: deviceId,
    storage,
    transport: network,
    generateId: () => Crypto.randomUUID(), // React Native não tem crypto.randomUUID
    backoff: { baseMs: 1000, maxMs: 10_000 }, // curto, para a demo
  });

  return { client, storage, network };
}

export default function App() {
  const sync = useRef<Sync | null>(null);
  const [ready, setReady] = useState(false);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [pending, setPending] = useState(0);
  const [title, setTitle] = useState("");
  const [offline, setOffline] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [lastSync, setLastSync] = useState<string>("nunca");

  /** Relê as tarefas e o tamanho da fila do SQLite local. */
  const refresh = useCallback(async () => {
    const s = sync.current;
    if (!s) return;
    const rows = await s.storage.listRows("tasks");
    setTasks(
      rows.map((r) => ({
        id: r.id,
        title: String(r.values.title ?? ""),
        done: Boolean(r.values.done),
      })),
    );
    // "agora + 1 dia" para contar também as ops esperando o backoff
    const queue = await s.storage.pendingOps(1000, Date.now() + 86_400_000);
    setPending(queue.length);
  }, []);

  const runSync = useCallback(async () => {
    const s = sync.current;
    if (!s || syncing) return;
    setSyncing(true);
    try {
      await s.client.sync();
      if (!s.network.offline) setLastSync(new Date().toLocaleTimeString());
    } finally {
      setSyncing(false);
      await refresh();
    }
  }, [refresh, syncing]);

  // inicialização
  useEffect(() => {
    setupSync().then(async (s) => {
      sync.current = s;
      setReady(true);
      await refresh();
    });
  }, [refresh]);

  // sync automático a cada 15 s
  useEffect(() => {
    if (!ready) return;
    const timer = setInterval(runSync, AUTO_SYNC_MS);
    return () => clearInterval(timer);
  }, [ready, runSync]);

  const addTask = async () => {
    const s = sync.current;
    const text = title.trim();
    if (!s || !text) return;
    await s.client.write("tasks", Crypto.randomUUID(), { title: text, done: false });
    setTitle("");
    await refresh();
  };

  const toggleTask = async (task: Task) => {
    await sync.current?.client.write("tasks", task.id, { done: !task.done });
    await refresh();
  };

  const removeTask = async (task: Task) => {
    await sync.current?.client.remove("tasks", task.id);
    await refresh();
  };

  const toggleOffline = (value: boolean) => {
    if (sync.current) sync.current.network.offline = value;
    setOffline(value);
  };

  if (!ready) {
    return (
      <View style={styles.center}>
        <ActivityIndicator />
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />

      <View style={styles.header}>
        <Text style={styles.title}>syncline todo</Text>
        <Text style={styles.muted}>Servidor: {serverUrl()}</Text>
      </View>

      <View style={styles.statusRow}>
        <View>
          <Text style={[styles.badge, offline ? styles.badgeOff : styles.badgeOn]}>
            {offline ? "● offline" : "● online"}
          </Text>
          <Text style={styles.muted}>
            {pending} na fila · último sync {lastSync}
          </Text>
        </View>
        <View style={styles.switchRow}>
          <Text style={styles.muted}>Simular offline</Text>
          <Switch value={offline} onValueChange={toggleOffline} />
        </View>
      </View>

      <Pressable style={styles.syncButton} onPress={runSync} disabled={syncing}>
        {syncing ? <ActivityIndicator color="#fff" /> : <Text style={styles.syncText}>Sincronizar</Text>}
      </Pressable>

      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          placeholder="Nova tarefa"
          value={title}
          onChangeText={setTitle}
          onSubmitEditing={addTask}
          editable={!syncing}
        />
        <Pressable style={styles.addButton} onPress={addTask} disabled={syncing}>
          <Text style={styles.syncText}>+</Text>
        </Pressable>
      </View>

      <FlatList
        data={tasks}
        keyExtractor={(t) => t.id}
        contentContainerStyle={{ paddingBottom: 40 }}
        ListEmptyComponent={<Text style={[styles.muted, styles.empty]}>Nenhuma tarefa ainda.</Text>}
        renderItem={({ item }) => (
          <View style={styles.task}>
            <Pressable style={styles.taskMain} onPress={() => toggleTask(item)} disabled={syncing}>
              <Text style={styles.check}>{item.done ? "☑" : "☐"}</Text>
              <Text style={[styles.taskText, item.done && styles.taskDone]}>{item.title}</Text>
            </Pressable>
            <Pressable onPress={() => removeTask(item)} disabled={syncing} hitSlop={10}>
              <Text style={styles.delete}>✕</Text>
            </Pressable>
          </View>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#f6f7f9", paddingTop: 56 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  header: { paddingHorizontal: 20, marginBottom: 12 },
  title: { fontSize: 26, fontWeight: "700", color: "#111" },
  muted: { color: "#6b7280", fontSize: 13 },
  statusRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginHorizontal: 20,
    padding: 14,
    backgroundColor: "#fff",
    borderRadius: 12,
  },
  switchRow: { alignItems: "center" },
  badge: { fontWeight: "700", marginBottom: 4 },
  badgeOn: { color: "#16a34a" },
  badgeOff: { color: "#dc2626" },
  syncButton: {
    margin: 20,
    marginBottom: 12,
    backgroundColor: "#2563eb",
    borderRadius: 12,
    padding: 14,
    alignItems: "center",
  },
  syncText: { color: "#fff", fontWeight: "700", fontSize: 16 },
  inputRow: { flexDirection: "row", marginHorizontal: 20, marginBottom: 12, gap: 8 },
  input: { flex: 1, backgroundColor: "#fff", borderRadius: 12, paddingHorizontal: 14, fontSize: 16 },
  addButton: {
    backgroundColor: "#111",
    borderRadius: 12,
    width: 48,
    alignItems: "center",
    justifyContent: "center",
  },
  empty: { textAlign: "center", marginTop: 40 },
  task: {
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: 20,
    marginBottom: 8,
    padding: 14,
    backgroundColor: "#fff",
    borderRadius: 12,
  },
  taskMain: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10 },
  check: { fontSize: 20 },
  taskText: { fontSize: 16, color: "#111", flexShrink: 1 },
  taskDone: { textDecorationLine: "line-through", color: "#9ca3af" },
  delete: { color: "#9ca3af", fontSize: 18, paddingLeft: 12 },
});
