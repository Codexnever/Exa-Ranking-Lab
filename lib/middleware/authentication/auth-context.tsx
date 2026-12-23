"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  startTransition,
  useCallback,
  useRef,
} from "react";
import { toast } from "sonner";
import type { AuthContextType } from "@/types/type";
import { useRouter } from "next/navigation";
import type { Models } from "appwrite";
import { account, login, register, logout } from "@/app/server/appwrite/appwrite";

const AuthContext = createContext<AuthContextType | undefined>(undefined);

function getSafeReturnTo(raw: string | null): string {
  if (!raw) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "/";
  try {
    const resolved = new URL(raw, window.location.origin);
    if (resolved.origin !== window.location.origin) return "/";
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return "/";
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<Models.User<Models.Preferences> | null>(null);
  const [initializing, setInitializing] = useState(true); // true until first session check completes
  const [loading, setLoading] = useState(false);          // true only during login/logout/register actions
  const router = useRouter();
  const authInFlight = useRef(false);

  /**
   * Fetches current session from /api/verify-session.
   * Returns the user object on success, null on failure.
   * Always sets initializing=false after the first call.
   */
  const fetchUser = useCallback(async (): Promise<Models.User<Models.Preferences> | null> => {
    try {
      const res = await fetch("/api/verify-session", {
        credentials: "include",
        cache: "no-store", // never serve a stale cached 401
      });

      if (!res.ok) {
        setUser(null);
        return null;
      }

      const data = await res.json();

      // Validate response shape before trusting it
      if (!data?.$id) {
        console.error("[Auth] Unexpected session response shape:", data);
        setUser(null);
        return null;
      }

      setUser(data);
      return data;
    } catch (err) {
      console.error("[Auth] fetchUser error:", err);
      setUser(null);
      return null;
    } finally {
      // Only cleared after the very first check — not on every refresh call
      setInitializing(false);
    }
  }, []);

  // ─── Initial session check on mount ───────────────────────────────────────
  useEffect(() => {
    fetchUser();
  }, [fetchUser]);

  // ─── JWT auto-refresh every 12 min (before 15-min Appwrite expiration) ────
  useEffect(() => {
    if (!user) return;

    const refreshJwtCookie = async (): Promise<Models.User<Models.Preferences> | null> => {
      try {
        const jwtRes = await account.createJWT();
        if (!jwtRes?.jwt) return null;
        const cookieRes = await fetch("/api/set-cookie", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ jwt: jwtRes.jwt }),
        });
        if (!cookieRes.ok) return null;
        return await fetchUser();
      } catch {
        return null;
      }
    };

    const interval = setInterval(async () => {
      console.log("[Auth] Auto-refreshing JWT...");
      const refreshed = await refreshJwtCookie();

      if (!refreshed) {
        console.warn("[Auth] JWT refresh failed — logging out");
        toast.error("Session expired. Please login again.");
        await fetch("/api/logout", { method: "POST", credentials: "include" }).catch(() => {});
        await logout().catch(() => {});
        setUser(null);
        startTransition(() => {
          router.replace("/auth");
        });
      } else {
        console.log("[Auth] JWT refreshed successfully");
      }
    }, 12 * 60 * 1000); // 12 minutes

    return () => clearInterval(interval);
  }, [user, fetchUser, router]);

  // ─── Login ─────────────────────────────────────────────────────────────────
  const loginFn = async (email: string, password: string) => {
    if (authInFlight.current) return;
    authInFlight.current = true;
    setLoading(true);
    try {
      await login(email, password);

      // fetchUser both sets state AND returns the user so we can verify
      const userData = await fetchUser();

      if (!userData) {
        throw new Error("Session not established after login");
      }

      toast.success("Logged in!", { id: "auth-login" });

      const returnTo = getSafeReturnTo(
        new URLSearchParams(window.location.search).get("returnTo")
      );

      // startTransition defers navigation until React has committed the auth state update
      startTransition(() => {
        router.replace(returnTo);
      });
    } catch (err) {
      // AuthForm owns auth error toasts.
      console.error("[Auth] Login error:", err);
      throw err;
    } finally {
      authInFlight.current = false;
      setLoading(false);
    }
  };

  // ─── Register ──────────────────────────────────────────────────────────────
  const registerFn = async (email: string, password: string, name: string) => {
    if (authInFlight.current) return;
    authInFlight.current = true;
    setLoading(true);
    try {
      await register(email, password, name);

      const userData = await fetchUser();

      if (!userData) {
        throw new Error("Session not established after registration");
      }

      const returnTo = getSafeReturnTo(
        new URLSearchParams(window.location.search).get("returnTo")
      );

      startTransition(() => {
        router.replace(returnTo);
      });
    } catch (err) {
      console.error("[Auth] Register error:", err);
      throw err;
    } finally {
      authInFlight.current = false;
      setLoading(false);
    }
  };

  // ─── Logout ────────────────────────────────────────────────────────────────
  const logoutFn = async () => {
    setLoading(true);
    try {
      await fetch("/api/logout", { method: "POST", credentials: "include" }).catch(() => {});
      await logout();
      setUser(null);
      localStorage.removeItem("scheduler-status");

      startTransition(() => {
        router.replace("/auth");
      });
    } catch (err) {
      console.error("[Auth] Logout error:", err);
      throw err; // caller owns toast; avoids false success
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        userId: user?.$id || null,
        initializing, // expose so AuthGate can block renders until auth is known
        loading,      // expose so forms can show spinner during login/register/logout
        login: loginFn,
        register: registerFn,
        logout: logoutFn,
        refreshSession: fetchUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error("useAuth must be used within AuthProvider");
  return auth;
}
