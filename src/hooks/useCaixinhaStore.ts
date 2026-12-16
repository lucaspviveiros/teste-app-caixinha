import { useCallback, useEffect, useRef, useState } from 'react';
import {
  User,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import {
  DocumentReference,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import { normalizeMemberStatus } from '../lib/calculations';
import {
  OperationType,
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  testConnection,
} from '../lib/firebase';
import {
  CaixinhaConfig,
  CaixinhaExpense,
  CaixinhaMember,
  MemberEntry,
  MemberStatus,
  MonthSummary,
} from '../types/caixinha';

const DEFAULT_CAIXINHA_ID = 'caixinha-oeste-rj4';

export interface AuthStatusInfo {
  envConfigured: boolean;
  passwordClaimed: boolean;
  isAdmin: boolean;
  usernameHint: string;
}

interface ServerSnapshotResponse {
  version: number;
  isAdmin: boolean;
  config: CaixinhaConfig;
  members: CaixinhaMember[];
  summaries: Record<string, MonthSummary>;
  expenses: CaixinhaExpense[];
}

interface CloudSnapshotData {
  version: number;
  config: CaixinhaConfig;
  members: CaixinhaMember[];
  summaries: Record<string, MonthSummary>;
  expenses: CaixinhaExpense[];
}

interface PublicSnapshotDoc {
  name?: string;
  initialBalance?: number;
  startMonth?: string;
  version?: number;
  membersMap?: Record<
    string,
    {
      matricula?: string;
      order?: number;
      status?: MemberStatus;
      entries?: Record<string, MemberEntry>;
    }
  >;
  summaries?: Record<string, MonthSummary>;
  expensesMap?: Record<
    string,
    {
      monthKey?: string;
      description?: string;
      amount?: number;
      category?: string;
    }
  >;
}

const EMPTY_CONFIG: CaixinhaConfig = {
  id: DEFAULT_CAIXINHA_ID,
  ownerId: 'viewer',
  name: 'Caixinha Oeste RJ4',
  initialBalance: 0,
  startMonth: '2025-09',
};

type BatchOp =
  | { type: 'set'; ref: DocumentReference; data: Record<string, unknown> }
  | { type: 'update'; ref: DocumentReference; data: Record<string, unknown> }
  | { type: 'delete'; ref: DocumentReference };

async function commitBatchOps(ops: BatchOp[]): Promise<void> {
  const CHUNK_SIZE = 400;
  for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
    const chunk = ops.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    for (const op of chunk) {
      if (op.type === 'set') {
        batch.set(op.ref, op.data);
      } else if (op.type === 'update') {
        batch.update(op.ref, op.data);
      } else {
        batch.delete(op.ref);
      }
    }
    await batch.commit();
  }
}

export function useCaixinhaStore() {
  // Hold ADM Bearer token strictly in memory (never in localStorage or sessionStorage)
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const adminTokenRef = useRef<string | null>(null);
  adminTokenRef.current = adminToken;

  const [authStatus, setAuthStatus] = useState<AuthStatusInfo>({
    envConfigured: true,
    passwordClaimed: true,
    isAdmin: false,
    usernameHint: 'ADM',
  });
  const [initialLoading, setInitialLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [user, setUser] = useState<User | null>(null);
  const [hasCloudData, setHasCloudData] = useState(false);
  const [cloudSaving, setCloudSaving] = useState(false);
  const [lastCloudSyncAt, setLastCloudSyncAt] = useState<string | null>(null);

  const [config, setConfig] = useState<CaixinhaConfig>(EMPTY_CONFIG);
  const [members, setMembers] = useState<CaixinhaMember[]>([]);
  const [summaries, setSummaries] = useState<Record<string, MonthSummary>>({});
  const [expenses, setExpenses] = useState<CaixinhaExpense[]>([]);

  const serverVersionRef = useRef<number>(1);
  const restoredFromCloudRef = useRef<boolean>(false);
  const latestSnapshotRef = useRef<{
    version: number;
    config: CaixinhaConfig;
    members: CaixinhaMember[];
    summaries: Record<string, MonthSummary>;
    expenses: CaixinhaExpense[];
  } | null>(null);

  const isAdmin = Boolean(adminToken && authStatus.isAdmin);
  const isCloudMode = Boolean(user && hasCloudData);

  const applyServerSnapshot = useCallback((data: ServerSnapshotResponse) => {
    serverVersionRef.current = data.version || 1;
    latestSnapshotRef.current = {
      version: data.version || 1,
      config: data.config,
      members: data.members,
      summaries: data.summaries || {},
      expenses: data.expenses || [],
    };
    setConfig(data.config);
    setMembers(
      data.members.map((m) => ({
        ...m,
        status: normalizeMemberStatus(m.status),
      }))
    );
    setSummaries(data.summaries || {});
    setExpenses(data.expenses || []);
    setAuthStatus((prev) => ({
      ...prev,
      isAdmin: Boolean(data.isAdmin),
    }));
  }, []);

  const applyPublicSnapshotDoc = useCallback(
    (data: PublicSnapshotDoc, caixinhaId = DEFAULT_CAIXINHA_ID) => {
      const cloudVersion = typeof data.version === 'number' ? data.version : 1;
      if (cloudVersion <= serverVersionRef.current && serverVersionRef.current > 1) {
        return;
      }

      const restoredMembers: CaixinhaMember[] = Object.entries(data.membersMap || {})
        .map(([id, m], idx) => ({
          id,
          ownerId: 'viewer',
          caixinhaId,
          name: '',
          matricula: String(m.matricula ?? ''),
          order: Number(m.order ?? idx + 1),
          status: normalizeMemberStatus(m.status),
          entries: m.entries || {},
        }))
        .sort((a, b) => a.order - b.order);

      const restoredExpenses: CaixinhaExpense[] = Object.entries(data.expensesMap || {}).map(
        ([id, e]) => ({
          id,
          ownerId: 'viewer',
          caixinhaId,
          monthKey: String(e.monthKey || '2025-09'),
          description: String(e.description || ''),
          amount: Number(e.amount ?? 0),
          category: String(e.category || 'Geral'),
        })
      );

      if (restoredMembers.length === 0) return;

      const baseConfig = latestSnapshotRef.current?.config || EMPTY_CONFIG;
      applyServerSnapshot({
        version: Math.max(serverVersionRef.current, cloudVersion),
        isAdmin: Boolean(adminTokenRef.current),
        config: {
          id: caixinhaId,
          ownerId: 'viewer',
          name: String(data.name || baseConfig.name),
          initialBalance: Number(data.initialBalance ?? baseConfig.initialBalance),
          startMonth: String(data.startMonth || baseConfig.startMonth),
        },
        members: restoredMembers,
        summaries: data.summaries || {},
        expenses: restoredExpenses,
      });
    },
    [applyServerSnapshot]
  );

  const fetchAuthStatus = useCallback(async (tokenOverride?: string | null) => {
    const token = tokenOverride !== undefined ? tokenOverride : adminTokenRef.current;
    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    try {
      const res = await fetch('/api/auth/status', { headers });
      if (res.ok) {
        const json = (await res.json()) as AuthStatusInfo;
        setAuthStatus(json);
        if (token && !json.isAdmin) {
          setAdminToken(null);
        }
      }
    } catch {
      // Ignore transient network errors
    }
  }, []);

  const loadPublicSnapshotFallback = useCallback(
    async (serverSnapshot: ServerSnapshotResponse) => {
      try {
        const caixinhaId = serverSnapshot.config?.id || DEFAULT_CAIXINHA_ID;
        const snap = await getDoc(doc(db, 'publicSnapshots', caixinhaId));
        if (!snap.exists()) return;
        applyPublicSnapshotDoc(snap.data() as PublicSnapshotDoc, caixinhaId);
      } catch {
        // Non-fatal fallback if offline or not yet published
      }
    },
    [applyPublicSnapshotDoc]
  );

  const fetchCaixinha = useCallback(
    async (tokenOverride?: string | null) => {
      const token = tokenOverride !== undefined ? tokenOverride : adminTokenRef.current;
      const headers: Record<string, string> = {};
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      try {
        const res = await fetch('/api/caixinha', { headers, cache: 'no-store' });
        if (!res.ok) {
          throw new Error('Falha ao carregar os dados online da Caixinha.');
        }
        const data = (await res.json()) as ServerSnapshotResponse;
        applyServerSnapshot(data);
        setActionError(null);

        // If container restarted fresh (version 1) or cloud is newer for viewers, overlay public cloud snapshot
        if (!data.isAdmin) {
          void loadPublicSnapshotFallback(data);
        }
      } catch (err) {
        setActionError(
          err instanceof Error ? err.message : 'Erro ao carregar dados online.'
        );
      } finally {
        setInitialLoading(false);
      }
    },
    [applyServerSnapshot, loadPublicSnapshotFallback]
  );

  const loadCloudSnapshot = useCallback(
    async (activeUser: User, caixinhaId = DEFAULT_CAIXINHA_ID): Promise<CloudSnapshotData | null> => {
      const caixinhaRef = doc(db, 'caixinhas', caixinhaId);
      const publicRef = doc(db, 'publicSnapshots', caixinhaId);
      let caixinhaSnap;
      let publicSnap;
      try {
        [caixinhaSnap, publicSnap] = await Promise.all([getDoc(caixinhaRef), getDoc(publicRef)]);
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, `caixinhas/${caixinhaId}`);
      }
      if (!caixinhaSnap || !caixinhaSnap.exists()) {
        return null;
      }

      const cData = caixinhaSnap.data() as {
        ownerId?: string;
        name?: string;
        initialBalance?: number;
        startMonth?: string;
      };
      const targetOwnerId = cData.ownerId || activeUser.uid;
      const cloudVersion =
        publicSnap && publicSnap.exists()
          ? Number((publicSnap.data() as { version?: number }).version ?? 2)
          : 2;

      try {
        const [membersSnap, summariesSnap, expensesSnap] = await Promise.all([
          getDocs(
            query(
              collection(db, `caixinhas/${caixinhaId}/members`),
              where('ownerId', '==', targetOwnerId),
              limit(500)
            )
          ),
          getDocs(
            query(
              collection(db, `caixinhas/${caixinhaId}/monthSummaries`),
              where('ownerId', '==', targetOwnerId),
              limit(500)
            )
          ),
          getDocs(
            query(
              collection(db, `caixinhas/${caixinhaId}/expenses`),
              where('ownerId', '==', targetOwnerId),
              limit(500)
            )
          ),
        ]);

        const cloudMembers: CaixinhaMember[] = membersSnap.docs
          .map((d) => {
            const m = d.data() as Partial<CaixinhaMember>;
            return {
              id: d.id,
              ownerId: String(m.ownerId || targetOwnerId),
              caixinhaId,
              name: String(m.name || ''),
              matricula: String(m.matricula || ''),
              order: Number(m.order ?? 1),
              status: normalizeMemberStatus(m.status),
              entries: (m.entries || {}) as Record<string, MemberEntry>,
            };
          })
          .sort((a, b) => a.order - b.order);

        const cloudSummaries: Record<string, MonthSummary> = {};
        summariesSnap.docs.forEach((d) => {
          const s = d.data() as Partial<MonthSummary>;
          const mk = String(s.monthKey || d.id);
          cloudSummaries[mk] = {
            id: mk,
            ownerId: String(s.ownerId || targetOwnerId),
            caixinhaId,
            monthKey: mk,
            extras: Number(s.extras ?? 0),
            juros: Number(s.juros ?? 0),
            ...(typeof s.previousBalanceOverride === 'number'
              ? { previousBalanceOverride: s.previousBalanceOverride }
              : {}),
            notes: String(s.notes || ''),
          };
        });

        const cloudExpenses: CaixinhaExpense[] = expensesSnap.docs.map((d) => {
          const e = d.data() as Partial<CaixinhaExpense>;
          return {
            id: d.id,
            ownerId: String(e.ownerId || targetOwnerId),
            caixinhaId,
            monthKey: String(e.monthKey || '2025-09'),
            description: String(e.description || ''),
            amount: Number(e.amount ?? 0),
            category: String(e.category || 'Geral'),
          };
        });

        return {
          version: cloudVersion,
          config: {
            id: caixinhaId,
            ownerId: targetOwnerId,
            name: String(cData.name || 'Caixinha Oeste RJ4'),
            initialBalance: Number(cData.initialBalance ?? 0),
            startMonth: String(cData.startMonth || '2025-09'),
          },
          members: cloudMembers,
          summaries: cloudSummaries,
          expenses: cloudExpenses,
        };
      } catch (error) {
        handleFirestoreError(error, OperationType.LIST, `caixinhas/${caixinhaId}`);
      }
    },
    []
  );

  const importSnapshotToServer = useCallback(
    async (snapshot: CloudSnapshotData, tokenOverride?: string | null) => {
      const token = tokenOverride !== undefined ? tokenOverride : adminTokenRef.current;
      if (!token) return false;
      const res = await fetch('/api/caixinha/import-snapshot', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          version: Math.max(serverVersionRef.current + 1, snapshot.version, 2),
          config: snapshot.config,
          members: snapshot.members,
          summaries: snapshot.summaries,
          expenses: snapshot.expenses,
        }),
      });
      if (!res.ok) return false;
      const updated = (await res.json()) as ServerSnapshotResponse;
      applyServerSnapshot(updated);
      restoredFromCloudRef.current = true;
      return true;
    },
    [applyServerSnapshot]
  );

  const syncSnapshotToCloud = useCallback(
    async (snapshot: {
      version?: number;
      config: CaixinhaConfig;
      members: CaixinhaMember[];
      summaries: Record<string, MonthSummary>;
      expenses: CaixinhaExpense[];
    }) => {
      const activeUser = auth.currentUser;
      if (!activeUser || !activeUser.emailVerified || !adminTokenRef.current) return;

      setCloudSaving(true);
      const uid = activeUser.uid;
      const caixinhaId = snapshot.config.id || DEFAULT_CAIXINHA_ID;

      try {
        const caixinhaRef = doc(db, 'caixinhas', caixinhaId);
        const publicRef = doc(db, 'publicSnapshots', caixinhaId);

        const [caixinhaSnap, publicSnap] = await Promise.all([
          getDoc(caixinhaRef),
          getDoc(publicRef),
        ]);

        const existingOwnerId = caixinhaSnap.exists()
          ? String((caixinhaSnap.data() as { ownerId?: string }).ownerId || uid)
          : uid;

        const [existingMembersSnap, existingSummariesSnap, existingExpensesSnap] =
          await Promise.all([
            getDocs(
              query(
                collection(db, `caixinhas/${caixinhaId}/members`),
                where('ownerId', '==', existingOwnerId),
                limit(500)
              )
            ),
            getDocs(
              query(
                collection(db, `caixinhas/${caixinhaId}/monthSummaries`),
                where('ownerId', '==', existingOwnerId),
                limit(500)
              )
            ),
            getDocs(
              query(
                collection(db, `caixinhas/${caixinhaId}/expenses`),
                where('ownerId', '==', existingOwnerId),
                limit(500)
              )
            ),
          ]);

        const existingMemberIds = new Set(existingMembersSnap.docs.map((d) => d.id));
        const existingSummaryIds = new Set(existingSummariesSnap.docs.map((d) => d.id));
        const existingExpenseIds = new Set(existingExpensesSnap.docs.map((d) => d.id));

        const ops: BatchOp[] = [];

        if (caixinhaSnap.exists()) {
          ops.push({
            type: 'update',
            ref: caixinhaRef,
            data: {
              name: snapshot.config.name.slice(0, 100),
              initialBalance: Number(snapshot.config.initialBalance),
              startMonth: snapshot.config.startMonth,
              updatedAt: serverTimestamp(),
            },
          });
        } else {
          ops.push({
            type: 'set',
            ref: caixinhaRef,
            data: {
              ownerId: uid,
              name: snapshot.config.name.slice(0, 100),
              initialBalance: Number(snapshot.config.initialBalance),
              startMonth: snapshot.config.startMonth,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            },
          });
        }

        const currentMemberIds = new Set<string>();
        snapshot.members.forEach((m, index) => {
          currentMemberIds.add(m.id);
          const mRef = doc(db, `caixinhas/${caixinhaId}/members`, m.id);
          const safeName = (m.name || `Matrícula ${m.matricula || m.id}`).slice(0, 80);
          const safeMatricula = (m.matricula || '').slice(0, 30);
          const safeOrder = Number(m.order || index + 1);
          const safeStatus = normalizeMemberStatus(m.status);
          const safeEntries = m.entries || {};

          if (existingMemberIds.has(m.id)) {
            ops.push({
              type: 'update',
              ref: mRef,
              data: {
                name: safeName,
                matricula: safeMatricula,
                order: safeOrder,
                status: safeStatus,
                entries: safeEntries,
                updatedAt: serverTimestamp(),
              },
            });
          } else {
            ops.push({
              type: 'set',
              ref: mRef,
              data: {
                ownerId: existingOwnerId,
                caixinhaId,
                name: safeName,
                matricula: safeMatricula,
                order: safeOrder,
                status: safeStatus,
                entries: safeEntries,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              },
            });
          }
        });

        for (const oldId of existingMemberIds) {
          if (!currentMemberIds.has(oldId)) {
            ops.push({
              type: 'delete',
              ref: doc(db, `caixinhas/${caixinhaId}/members`, oldId),
            });
          }
        }

        const currentSummaryIds = new Set<string>();
        Object.values(snapshot.summaries).forEach((s) => {
          currentSummaryIds.add(s.monthKey);
          const sRef = doc(db, `caixinhas/${caixinhaId}/monthSummaries`, s.monthKey);
          const mutableFields: Record<string, unknown> = {
            extras: Number(s.extras ?? 0),
            juros: Number(s.juros ?? 0),
            notes: (s.notes || '').slice(0, 300),
            updatedAt: serverTimestamp(),
          };
          if (typeof s.previousBalanceOverride === 'number') {
            mutableFields.previousBalanceOverride = s.previousBalanceOverride;
          }

          if (existingSummaryIds.has(s.monthKey)) {
            ops.push({
              type: 'update',
              ref: sRef,
              data: mutableFields,
            });
          } else {
            ops.push({
              type: 'set',
              ref: sRef,
              data: {
                ownerId: existingOwnerId,
                caixinhaId,
                monthKey: s.monthKey,
                ...mutableFields,
                createdAt: serverTimestamp(),
              },
            });
          }
        });

        for (const oldId of existingSummaryIds) {
          if (!currentSummaryIds.has(oldId)) {
            ops.push({
              type: 'delete',
              ref: doc(db, `caixinhas/${caixinhaId}/monthSummaries`, oldId),
            });
          }
        }

        const currentExpenseIds = new Set<string>();
        snapshot.expenses.forEach((e) => {
          currentExpenseIds.add(e.id);
          const eRef = doc(db, `caixinhas/${caixinhaId}/expenses`, e.id);
          const mutableFields = {
            monthKey: e.monthKey,
            description: (e.description || 'Gasto').slice(0, 140),
            amount: Number(e.amount),
            category: (e.category || 'Geral').slice(0, 40),
            updatedAt: serverTimestamp(),
          };

          if (existingExpenseIds.has(e.id)) {
            ops.push({
              type: 'update',
              ref: eRef,
              data: mutableFields,
            });
          } else {
            ops.push({
              type: 'set',
              ref: eRef,
              data: {
                ownerId: existingOwnerId,
                caixinhaId,
                ...mutableFields,
                createdAt: serverTimestamp(),
              },
            });
          }
        });

        for (const oldId of existingExpenseIds) {
          if (!currentExpenseIds.has(oldId)) {
            ops.push({
              type: 'delete',
              ref: doc(db, `caixinhas/${caixinhaId}/expenses`, oldId),
            });
          }
        }

        // Public non-PII snapshot (never includes member names)
        const membersMap: Record<string, unknown> = {};
        snapshot.members.forEach((m, index) => {
          membersMap[m.id] = {
            matricula: (m.matricula || '').slice(0, 30),
            order: Number(m.order || index + 1),
            status: normalizeMemberStatus(m.status),
            entries: m.entries || {},
          };
        });

        const expensesMap: Record<string, unknown> = {};
        snapshot.expenses.forEach((e) => {
          expensesMap[e.id] = {
            monthKey: e.monthKey,
            description: (e.description || 'Gasto').slice(0, 140),
            amount: Number(e.amount),
            category: (e.category || 'Geral').slice(0, 40),
          };
        });

        const cleanSummaries: Record<string, unknown> = {};
        Object.values(snapshot.summaries).forEach((s) => {
          cleanSummaries[s.monthKey] = {
            monthKey: s.monthKey,
            extras: Number(s.extras ?? 0),
            juros: Number(s.juros ?? 0),
            notes: (s.notes || '').slice(0, 300),
            ...(typeof s.previousBalanceOverride === 'number'
              ? { previousBalanceOverride: s.previousBalanceOverride }
              : {}),
          };
        });

        const existingPublicVersion = publicSnap.exists()
          ? Number((publicSnap.data() as { version?: number }).version ?? 0)
          : 0;
        const nextPublicVersion = Math.max(
          Number(snapshot.version ?? serverVersionRef.current),
          existingPublicVersion + 1
        );

        const publicMutable = {
          name: snapshot.config.name.slice(0, 100),
          initialBalance: Number(snapshot.config.initialBalance),
          startMonth: snapshot.config.startMonth,
          version: nextPublicVersion,
          membersMap,
          summaries: cleanSummaries,
          expensesMap,
          updatedAt: serverTimestamp(),
        };

        if (publicSnap.exists()) {
          ops.push({
            type: 'update',
            ref: publicRef,
            data: publicMutable,
          });
        } else {
          ops.push({
            type: 'set',
            ref: publicRef,
            data: {
              ownerId: uid,
              caixinhaId,
              ...publicMutable,
              createdAt: serverTimestamp(),
            },
          });
        }

        await commitBatchOps(ops);
        setHasCloudData(true);
        setLastCloudSyncAt(
          new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
        );
      } catch (error) {
        try {
          handleFirestoreError(error, OperationType.WRITE, `caixinhas/${caixinhaId}`);
        } catch (wrappedErr) {
          const msg = wrappedErr instanceof Error ? wrappedErr.message : String(wrappedErr);
          if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
            setActionError(
              'Sem permissão no Firebase para esta conta Google. Conecte com a conta autorizada ou verifique as regras.'
            );
          } else {
            setActionError('Erro ao sincronizar base com a nuvem Firebase.');
          }
        }
      } finally {
        setCloudSaving(false);
      }
    },
    []
  );

  // Initial load + SSE live online subscription + live Firestore public snapshot + tab wake-up refresh
  useEffect(() => {
    void testConnection();
    void fetchAuthStatus();
    void fetchCaixinha();

    const eventSource = new EventSource('/api/caixinha/stream');
    eventSource.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as { type?: string };
        if (msg.type === 'updated') {
          void fetchCaixinha();
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };

    const unsubPublic = onSnapshot(
      doc(db, 'publicSnapshots', DEFAULT_CAIXINHA_ID),
      (snap) => {
        if (!snap.exists()) return;
        if (!adminTokenRef.current) {
          applyPublicSnapshotDoc(snap.data() as PublicSnapshotDoc, DEFAULT_CAIXINHA_ID);
        }
      },
      () => {
        // Ignore transient offline listener warnings
      }
    );

    const handleWakeUp = () => {
      if (document.visibilityState === 'visible') {
        void fetchAuthStatus();
        void fetchCaixinha();
      }
    };
    window.addEventListener('online', handleWakeUp);
    document.addEventListener('visibilitychange', handleWakeUp);

    const pollInterval = window.setInterval(() => {
      void fetchCaixinha();
    }, 15000);

    return () => {
      eventSource.close();
      unsubPublic();
      window.removeEventListener('online', handleWakeUp);
      document.removeEventListener('visibilitychange', handleWakeUp);
      window.clearInterval(pollInterval);
    };
  }, [applyPublicSnapshotDoc, fetchAuthStatus, fetchCaixinha]);

  // Firebase Google Auth listener for persistent online cloud storage
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (nextUser) => {
      setUser(nextUser);
      if (nextUser && nextUser.emailVerified) {
        await testConnection();
        try {
          const cloudData = await loadCloudSnapshot(nextUser, DEFAULT_CAIXINHA_ID);
          const exists = Boolean(cloudData);
          setHasCloudData(exists);

          if (adminTokenRef.current) {
            if (cloudData) {
              if (
                (serverVersionRef.current <= 1 || cloudData.version > serverVersionRef.current) &&
                !restoredFromCloudRef.current
              ) {
                await importSnapshotToServer(cloudData, adminTokenRef.current);
              }
            } else if (latestSnapshotRef.current) {
              // First time connecting to cloud: immediately upload current base
              await syncSnapshotToCloud(latestSnapshotRef.current);
            }
          }
        } catch {
          setHasCloudData(false);
        }
      } else {
        setHasCloudData(false);
      }
    });
    return unsub;
  }, [importSnapshotToServer, loadCloudSnapshot, syncSnapshotToCloud]);

  const loginAdmin = useCallback(
    async (username: string, password: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        });
        const json = (await res.json()) as {
          token?: string;
          error?: string;
        };
        if (!res.ok || !json.token) {
          return { ok: false, error: json.error || 'Usuário ou senha inválidos.' };
        }
        adminTokenRef.current = json.token;
        setAdminToken(json.token);
        setAuthStatus((prev) => ({ ...prev, isAdmin: true, passwordClaimed: true }));
        await fetchCaixinha(json.token);

        const activeUser = auth.currentUser;
        if (activeUser && activeUser.emailVerified) {
          try {
            const cloudData = await loadCloudSnapshot(activeUser, DEFAULT_CAIXINHA_ID);
            if (cloudData) {
              setHasCloudData(true);
              if (
                (serverVersionRef.current <= 1 || cloudData.version > serverVersionRef.current) &&
                !restoredFromCloudRef.current
              ) {
                await importSnapshotToServer(cloudData, json.token);
              }
            } else if (latestSnapshotRef.current) {
              await syncSnapshotToCloud(latestSnapshotRef.current);
            }
          } catch {
            // Ignore restore errors on login
          }
        }
        return { ok: true };
      } catch {
        return { ok: false, error: 'Erro de conexão ao autenticar.' };
      }
    },
    [fetchCaixinha, importSnapshotToServer, loadCloudSnapshot, syncSnapshotToCloud]
  );

  const logoutAdmin = useCallback(async () => {
    adminTokenRef.current = null;
    setAdminToken(null);
    setAuthStatus((prev) => ({ ...prev, isAdmin: false }));
    await fetchCaixinha(null);
  }, [fetchCaixinha]);

  const mutateServer = useCallback(
    async (url: string, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', body?: unknown) => {
      const token = adminTokenRef.current;
      if (!token) {
        setActionError('Entre como usuário ADM para editar.');
        return;
      }
      setSaving(true);
      setActionError(null);
      try {
        const res = await fetch(url, {
          method,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (res.status === 401) {
          adminTokenRef.current = null;
          setAdminToken(null);
          setAuthStatus((prev) => ({ ...prev, isAdmin: false }));
          await fetchCaixinha(null);
          setActionError('Sessão ADM expirada. Entre novamente.');
          return;
        }
        const json = (await res.json()) as ServerSnapshotResponse & { error?: string };
        if (!res.ok) {
          setActionError(json.error || 'Erro ao salvar alteração online.');
          return;
        }
        applyServerSnapshot(json);

        // Auto-sync every saved ADM mutation to Firebase Firestore when connected
        if (auth.currentUser && auth.currentUser.emailVerified) {
          void syncSnapshotToCloud(json);
        }
      } catch (err) {
        setActionError(
          err instanceof Error ? err.message : 'Erro de rede ao salvar alteração.'
        );
      } finally {
        setSaving(false);
      }
    },
    [applyServerSnapshot, fetchCaixinha, syncSnapshotToCloud]
  );

  const updateMemberCell = useCallback(
    async (memberId: string, monthKey: string, entry: MemberEntry | null) => {
      await mutateServer(
        `/api/caixinha/members/${encodeURIComponent(memberId)}/cell`,
        'PUT',
        { monthKey, entry }
      );
    },
    [mutateServer]
  );

  const updateMemberStatus = useCallback(
    async (memberId: string, status: MemberStatus) => {
      await mutateServer(
        `/api/caixinha/members/${encodeURIComponent(memberId)}/status`,
        'PATCH',
        { status }
      );
    },
    [mutateServer]
  );

  const upsertMember = useCallback(
    async (payload: {
      id?: string;
      name: string;
      matricula: string;
      status: MemberStatus;
    }) => {
      if (payload.id) {
        await mutateServer(
          `/api/caixinha/members/${encodeURIComponent(payload.id)}`,
          'PUT',
          { name: payload.name, matricula: payload.matricula, status: payload.status }
        );
      } else {
        await mutateServer('/api/caixinha/members', 'POST', payload);
      }
    },
    [mutateServer]
  );

  const deleteMember = useCallback(
    async (memberId: string) => {
      await mutateServer(
        `/api/caixinha/members/${encodeURIComponent(memberId)}`,
        'DELETE'
      );
    },
    [mutateServer]
  );

  const updateMonthSummary = useCallback(
    async (
      monthKey: string,
      patch: Partial<Pick<MonthSummary, 'extras' | 'juros' | 'notes'>>
    ) => {
      await mutateServer(
        `/api/caixinha/summaries/${encodeURIComponent(monthKey)}`,
        'PUT',
        patch
      );
    },
    [mutateServer]
  );

  const addExpense = useCallback(
    async (payload: {
      monthKey: string;
      description: string;
      amount: number;
      category: string;
    }) => {
      await mutateServer('/api/caixinha/expenses', 'POST', payload);
    },
    [mutateServer]
  );

  const updateExpense = useCallback(
    async (
      expenseId: string,
      patch: Partial<Pick<CaixinhaExpense, 'monthKey' | 'description' | 'amount' | 'category'>>
    ) => {
      await mutateServer(
        `/api/caixinha/expenses/${encodeURIComponent(expenseId)}`,
        'PUT',
        patch
      );
    },
    [mutateServer]
  );

  const deleteExpense = useCallback(
    async (expenseId: string) => {
      await mutateServer(
        `/api/caixinha/expenses/${encodeURIComponent(expenseId)}`,
        'DELETE'
      );
    },
    [mutateServer]
  );

  const updateInitialBalance = useCallback(
    async (newBalance: number) => {
      await mutateServer('/api/caixinha/config', 'PUT', { initialBalance: newBalance });
    },
    [mutateServer]
  );

  const restoreSeed = useCallback(async () => {
    await mutateServer('/api/caixinha/restore-seed', 'POST');
  }, [mutateServer]);

  const signInGoogle = useCallback(async () => {
    if (!adminTokenRef.current) return;
    setActionError(null);
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      if (cred.user && cred.user.emailVerified) {
        const cloudData = await loadCloudSnapshot(cred.user, DEFAULT_CAIXINHA_ID);
        if (cloudData) {
          setHasCloudData(true);
          if (
            (serverVersionRef.current <= 1 || cloudData.version > serverVersionRef.current) &&
            !restoredFromCloudRef.current
          ) {
            await importSnapshotToServer(cloudData, adminTokenRef.current);
          }
        } else if (latestSnapshotRef.current) {
          // Immediately upload initial base when connecting to cloud for the first time
          await syncSnapshotToCloud(latestSnapshotRef.current);
        }
      }
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : 'Não foi possível entrar com o Google.'
      );
    }
  }, [importSnapshotToServer, loadCloudSnapshot, syncSnapshotToCloud]);

  const signOutUser = useCallback(async () => {
    setActionError(null);
    await signOut(auth);
    setHasCloudData(false);
    setLastCloudSyncAt(null);
  }, []);

  const syncCurrentToCloud = useCallback(async () => {
    await syncSnapshotToCloud({
      version: serverVersionRef.current,
      config,
      members,
      summaries,
      expenses,
    });
  }, [config, members, summaries, expenses, syncSnapshotToCloud]);

  const restoreFromCloud = useCallback(async () => {
    const activeUser = auth.currentUser;
    if (!activeUser || !activeUser.emailVerified || !adminTokenRef.current) return;
    setCloudSaving(true);
    setActionError(null);
    try {
      const cloudData = await loadCloudSnapshot(activeUser, DEFAULT_CAIXINHA_ID);
      if (!cloudData) {
        setActionError('Nenhum dado salvo encontrado na nuvem Firebase.');
        return;
      }
      const ok = await importSnapshotToServer(cloudData, adminTokenRef.current);
      if (!ok) {
        setActionError('Não foi possível restaurar os dados da nuvem.');
      }
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.GET, `caixinhas/${DEFAULT_CAIXINHA_ID}`);
      } catch {
        setActionError('Erro ao carregar dados da nuvem Firebase.');
      }
    } finally {
      setCloudSaving(false);
    }
  }, [importSnapshotToServer, loadCloudSnapshot]);

  return {
    isAdmin,
    authStatus,
    initialLoading,
    saving,
    user,
    hasCloudData,
    cloudSaving,
    lastCloudSyncAt,
    isCloudMode,
    actionError,
    config,
    members,
    summaries,
    expenses,
    loginAdmin,
    logoutAdmin,
    signInGoogle,
    signOutUser,
    syncCurrentToCloud,
    restoreFromCloud,
    updateMemberCell,
    updateMemberStatus,
    upsertMember,
    deleteMember,
    updateMonthSummary,
    addExpense,
    updateExpense,
    deleteExpense,
    updateInitialBalance,
    restoreSeed,
  };
}
