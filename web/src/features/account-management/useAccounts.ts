import { knownAuthorizationFailureMessage } from "./authorization-failure";
import { useQueryClient } from "@tanstack/react-query";
import { parse as parseDirectory } from "../model-directory/api";
import { useManagedMutation } from "../../shared/useManagedMutation";
import { useManagementSession } from "../../shared/session";
import { useEffect, useRef, useState, type FormEvent } from "react";
import * as sessionAPI from "../../shared/management";
import * as api from "./api";
import type { Account, AccountMode, AuthorizationFlow } from "./api";
// Keep authorization diagnostics local to this command; other account CAS errors use shared messages.
class AuthorizationCompletionError extends sessionAPI.ManagementError {}

export function useAccounts() {
  const owner = useManagementSession();
  const client = useQueryClient();
  const [session, setSession] = useState<sessionAPI.AdminSession | null>(
    owner.session,
  );
  const [checking, setChecking] = useState(true);
  const proof = useRef<string | null>(owner.session?.csrf ?? null);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [readAt, setReadAt] = useState<number | null>(null);
  const [configured, setConfigured] = useState(true);
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNoticeValue] = useState("");
  const [noticeTone, setNoticeTone] = useState("success");
  const [clock, setClock] = useState(performance.now());
  const [retryId, setRetryId] = useState<string>();
  function setNotice(text: string, tone = "success", retry?: string) {
    setRetryId(retry);
    setNoticeValue(text);
    setNoticeTone(tone);
  }
  const [flow, setFlow] = useState<
    (AuthorizationFlow & { accountID?: string }) | null
  >(null);
  const flowRef = useRef<{ flowID: string; csrf: string } | null>(null);
  const targetRef = useRef<Account | null>(null);
  const flowEpoch = useRef(0);
  const [flowStatus, setFlowStatus] = useState<api.AuthorizationStatus | null>(
    null,
  );
  const [callback, setCallback] = useState("");
  const [remaining, setRemaining] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const waitingRead = useRef<AbortController | null>(null);
  const epoch = useRef(0);
  const deadline = useRef(0);
  function current(version: number) {
    return version === epoch.current && !controller.current?.signal.aborted;
  }
  function clearFlow() {
    ++flowEpoch.current;
    flowRef.current = null;
    setFlowStatus(null);
    setFlow(null);
    setCallback("");
    setRemaining(0);
  }
  async function read(
    version: number,
    signal?: AbortSignal,
    quietUnauthorized = false,
  ) {
    try {
      const fresh = await sessionAPI.fetchSession(signal);
      if (!current(version) || signal?.aborted) return false;
      const replaced = !!proof.current && proof.current !== fresh.csrf;
      if (replaced) {
        const pending = flowRef.current;
        if (pending)
          void api
            .discardAuthorization(pending.flowID, pending.csrf)
            .catch(() => {});
        clearFlow();
        setReviewId(null);
        setNotice("管理会话已更新，请重新发起需要的授权流程。");
      }
      proof.current = fresh.csrf;
      setSession(fresh);
      if (!owner.adopt(fresh)) return false;
      const list = await api.fetchAccounts(signal);
      if (!current(version) || signal?.aborted) return false;
      setAccounts(list);
      setReadAt(Date.now() / 1000);
      setConfigured(true);
      setLocked(false);
      owner.lock("accounts", false);
      return replaced ? "replaced" : "same";
    } catch (cause) {
      if (current(version) && !signal?.aborted) {
        setLocked(true);
        if (
          cause instanceof sessionAPI.ManagementError &&
          cause.status === 404
        ) {
          setConfigured(false);
          setError("");
        } else if (
          cause instanceof sessionAPI.ManagementError &&
          cause.status === 401
        ) {
          proof.current = null;
          owner.invalidate();
          setSession(null);
          setAccounts([]);
          clearFlow();
          setNotice("");
          setError(quietUnauthorized ? "" : "管理会话已失效，请重新登录。");
        } else {
          setError("账号读取失败。重新读取成功前暂停变更。");
        }
      }
      return false;
    }
  }
  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    const timer = window.setInterval(() => setClock(performance.now()), 15000);
    const version = ++epoch.current;
    void read(version, abort.signal, true).finally(() => {
      if (current(version)) setChecking(false);
    });
    return () => {
      // This numeric epoch deliberately retires the current owner on exit.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      ++epoch.current;
      const pending = flowRef.current;
      flowRef.current = null;
      if (pending)
        void api
          .discardAuthorization(pending.flowID, pending.csrf)
          .catch(() => {});
      abort.abort();
      window.clearInterval(timer);
    };
    // This effect owns the page's entire lifetime and request cancellation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (
      !flow ||
      (flowStatus && flowStatus.status !== "pending") ||
      (flow.method !== "device" && flowStatus?.status === "pending")
    )
      return;
    // Once a callback is submitted, the backend exchange deadline owns its lifetime.
    const timer = window.setInterval(() => {
      const seconds = Math.max(
        0,
        Math.ceil((deadline.current - performance.now()) / 1000),
      );
      setRemaining(seconds);
      if (!seconds) {
        const pending = flowRef.current;
        if (pending)
          void api
            .discardAuthorization(pending.flowID, pending.csrf)
            .catch(() => {});
        flowRef.current = null;
        if (flow.method === "device") {
          setFlowStatus({ status: "expired", expiresInSeconds: 0 });
          setFlow({ ...flow, userCode: undefined });
        } else {
          clearFlow();
          setError("授权流程已过期，请重新发起。");
        }
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [flow, flowStatus]);
  useEffect(() => {
    if (
      flow?.method !== "device" ||
      flow.failureCode ||
      (flowStatus && flowStatus.status !== "pending")
    )
      return;
    const abort = new AbortController();
    const version = epoch.current;
    const generation = flowEpoch.current;
    let timer: number | undefined;
    async function poll() {
      try {
        const result = await api.fetchAuthorizationStatus(
          flow!.flowID,
          abort.signal,
        );
        if (
          abort.signal.aborted ||
          !current(version) ||
          generation !== flowEpoch.current
        )
          return;
        if (result.status === "pending") {
          // The server's deadline can shorten the local countdown, never extend it.
          deadline.current = Math.min(
            deadline.current,
            performance.now() + result.expiresInSeconds * 1000,
          );
          timer = window.setTimeout(() => void poll(), 1000);
          return;
        }
        setFlowStatus(result);
        setFlow((previous) =>
          previous ? { ...previous, userCode: undefined } : null,
        );
        if (result.status === "completed")
          await read(version, controller.current?.signal);
      } catch (cause) {
        if (
          abort.signal.aborted ||
          !current(version) ||
          generation !== flowEpoch.current
        )
          return;
        if (
          cause instanceof sessionAPI.ManagementError &&
          cause.status === 401
        ) {
          owner.invalidate();
          clearFlow();
          return;
        }
        setFlowStatus({
          status: "failed",
          expiresInSeconds: 0,
          failureCode: "status_unavailable",
        });
        setFlow((previous) =>
          previous ? { ...previous, userCode: undefined } : null,
        );
        const pending = flowRef.current;
        if (pending)
          void api
            .discardAuthorization(pending.flowID, pending.csrf)
            .catch(() => {});
      }
    }
    timer = window.setTimeout(() => void poll(), 1000);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
    // The flow id owns this read loop; terminal state retires it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flow?.flowID, flowStatus?.status]);
  async function reread() {
    if (managed.busy) return;
    waitingRead.current?.abort();
    setBusy(true);
    setError("");
    setNotice("");
    const version = epoch.current;
    await read(version, controller.current?.signal);
    if (current(version)) setBusy(false);
  }
  const managed = useManagedMutation({
    scope: "accounts",
    successNotification: false,
    errorMessage: (cause) =>
      cause instanceof AuthorizationCompletionError
        ? knownAuthorizationFailureMessage(cause.code)
        : cause instanceof sessionAPI.ManagementError &&
            cause.code === "authorization_required"
          ? "上游授权已失效。请重新读取账号后重新授权。"
          : undefined,
    invalidMessage: "提交内容无效，请检查显示名或授权信息后重试。",
    invalidate: [["overview"]],
    refresh: async (signal) => !!(await read(epoch.current, signal)),
  });
  async function mutation<T>(
    work: (csrf: string, signal?: AbortSignal) => Promise<T>,
    success:
      | string
      | ((result: T) => { text: string; warning: boolean; retry?: string }),
  ) {
    if (!session || busy || locked || managed.busy) return;
    waitingRead.current?.abort();
    setError("");
    setNotice("");
    await managed.run(
      async (csrf, signal) => {
        const result = await work(csrf, signal);
        if (signal.aborted) return;
        const refreshed = await read(epoch.current, signal);
        if (!refreshed) throw new Error("Account refresh failed");
        if (typeof success === "string") setNotice(success);
        else {
          const notice = success(result);
          setNotice(
            notice.text,
            notice.warning ? "warning" : "success",
            notice.retry,
          );
        }
      },
      typeof success === "string" ? success : "额度观测已完成。",
    );
  }
  async function begin(
    account: Account | null,
    method: "device" | "callback" = "device",
  ) {
    targetRef.current = account;
    const generation = ++flowEpoch.current;
    const version = epoch.current;
    await mutation(async (csrf, signal) => {
      const value = await api.beginAuthorization(account, csrf, signal, method);
      if (
        signal?.aborted ||
        !current(version) ||
        generation !== flowEpoch.current
      ) {
        void api.discardAuthorization(value.flowID, csrf).catch(() => {});
        return;
      }
      flowRef.current = { flowID: value.flowID, csrf };
      setFlowStatus(
        value.failureCode
          ? {
              status: "failed",
              failureCode: value.failureCode,
              expiresInSeconds: 0,
            }
          : null,
      );
      deadline.current = performance.now() + value.expiresInSeconds * 1000;
      setRemaining(value.expiresInSeconds);
      setFlow({ ...value, ...(account ? { accountID: account.id } : {}) });
    }, "授权流程已准备好，请在新窗口完成登录。");
  }
  async function complete(event: FormEvent) {
    event.preventDefault();
    if (!flow || !callback.trim() || !remaining || busy || locked) return;
    const pending = flow,
      value = callback.trim();
    setCallback("");
    setFlow({ ...pending, authorizationURL: undefined });
    setFlowStatus({ status: "pending", expiresInSeconds: remaining });
    const version = epoch.current;
    const generation = flowEpoch.current;
    await mutation(
      async (csrf, signal) => {
        try {
          const account = await api.completeAuthorization(
            pending.flowID,
            value,
            csrf,
            signal,
          );
          if (current(version) && generation === flowEpoch.current) clearFlow();
          return account;
        } catch (cause) {
          let diagnosed = false;
          let failureCode = "authorization_failed";
          // Read the consumed flow before discarding it; never retain or replay the callback.
          try {
            const result = await api.fetchAuthorizationStatus(
              pending.flowID,
              signal,
            );
            if (
              !signal?.aborted &&
              current(version) &&
              generation === flowEpoch.current &&
              result.status === "failed"
            ) {
              diagnosed = true;
              if (knownAuthorizationFailureMessage(result.failureCode))
                failureCode = result.failureCode!;
              setFlowStatus(result);
            }
          } catch {
            /* The original mutation still owns unknown-result recovery. */
          }
          if (
            !diagnosed &&
            current(version) &&
            generation === flowEpoch.current
          )
            clearFlow();
          if (diagnosed && cause instanceof sessionAPI.ManagementError)
            throw new AuthorizationCompletionError(cause.status, failureCode);
          throw cause;
        } finally {
          if (current(version) && generation === flowEpoch.current)
            flowRef.current = null;
          void api.discardAuthorization(pending.flowID, csrf).catch(() => {});
        }
      },
      pending.accountID
        ? "重新授权已完成，账号身份与使用策略保持不变。"
        : (saved) => {
            setReviewId(saved.id);
            return {
              text: "授权已验证并保存，新账号默认禁用。",
              warning: false,
            };
          },
    );
  }
  async function cancel() {
    if (flowStatus?.status === "completed" && noticeTone === "success")
      setNotice("");
    const pending = flowRef.current;
    clearFlow();
    if (pending) {
      try {
        await api.discardAuthorization(pending.flowID, pending.csrf);
      } catch {
        if (proof.current === pending.csrf)
          setError("取消结果尚未确认，流程会在期限结束后失效。");
      }
    }
  }
  async function switchToCallback() {
    const target = targetRef.current;
    await cancel();
    await begin(target, "callback");
  }
  async function discoverModels(
    id: string,
    csrf: string,
    signal?: AbortSignal,
  ) {
    try {
      parseDirectory(
        await sessionAPI.request(
          "/api/accounts/" + encodeURIComponent(id) + "/model-candidates",
          { method: "POST", csrf, signal, timeout: 35000 },
        ),
      );
      void client.invalidateQueries({ queryKey: ["model-directory"] });
      return true;
    } catch {
      return false;
    }
  }
  function retryDiscovery(id: string) {
    void mutation(
      (csrf, signal) => discoverModels(id, csrf, signal),
      (ok) => ({
        text: ok ? "模型列表已刷新。" : "账号已启用，模型列表刷新失败。",
        warning: !ok,
        retry: ok ? undefined : id,
      }),
    );
  }
  function setMode(account: Account, mode: AccountMode, discover = false) {
    void mutation(
      async (csrf, signal) => {
        const saved = await api.setMode(account, mode, csrf, signal);
        if (mode !== "enabled" || !discover || signal?.aborted)
          return { failed: false };
        return { failed: !(await discoverModels(saved.id, csrf, signal)) };
      },
      ({ failed }) => {
        setReviewId(null);
        return {
          text: failed ? "账号已启用，模型列表刷新失败。" : "账号策略已更新。",
          warning: failed,
          retry: failed ? account.id : undefined,
        };
      },
    );
  }
  function forceStop(account: Account) {
    void mutation(
      (csrf, signal) => api.forceStop(account, csrf, signal),
      (count) => ({
        text: count
          ? `已向 ${count} 个请求发送取消信号。`
          : "没有剩余请求需要取消。",
        warning: false,
      }),
    );
  }
  const waiting = accounts.some(
    (account) => account.mode === "disabled" && (account.inFlight ?? 0) > 0,
  );
  useEffect(() => {
    if (!waiting || busy || managed.busy || locked || flow) return;
    const abort = new AbortController();
    waitingRead.current = abort;
    const version = epoch.current;
    let timer: number;
    async function poll() {
      if (document.visibilityState === "visible") {
        const result = await read(version, abort.signal);
        if (!result) return;
      }
      if (!abort.signal.aborted)
        timer = window.setTimeout(() => void poll(), 2000);
    }
    timer = window.setTimeout(() => void poll(), 2000);
    return () => {
      abort.abort();
      if (waitingRead.current === abort) waitingRead.current = null;
      window.clearTimeout(timer);
    };
    // The loop is scoped to this page and only runs while a disabled account has live work.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, busy, managed.busy, locked, flow, owner.generation]);
  function invalidate() {
    ++epoch.current;
    proof.current = null;
    owner.invalidate();
    setSession(null);
    setAccounts([]);
    clearFlow();
    setNotice("");
    setLocked(true);
    setBusy(false);
  }
  return {
    accounts,
    csrf: session?.csrf ?? "",
    reviewId,
    setReviewId,
    readAt,
    configured,
    checking,
    busy: busy || managed.busy,
    locked: locked || owner.locked("accounts"),
    error,
    notice,
    noticeTone,
    clock,
    flow,
    flowStatus,
    switchToCallback,
    callback,
    setCallback,
    remaining,
    reread,
    mutation,
    begin,
    complete,
    cancel,
    retryDiscovery:
      retryId && accounts.some((a) => a.id === retryId && a.mode === "enabled")
        ? () => retryDiscovery(retryId)
        : undefined,
    setMode,
    forceStop,
    invalidate,
  };
}
