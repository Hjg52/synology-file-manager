import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../lib/auth";
import { LoginPage } from "./LoginPage";

type Handler = (url: string, init?: RequestInit) => { status: number; body: unknown };

function mockFetch(handler: Handler) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const { status, body } = handler(String(input), init);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
}

const statusOk = { version: "0.1.0", configured: true, issues: [], cloudflareAccess: true, cookieSecure: true, dsm: { reachable: true } };

function renderLogin() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <AuthProvider>
          <LoginPage />
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("LoginPage", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it("walks through the 2-step verification flow", async () => {
    const logins: unknown[] = [];
    mockFetch((url, init) => {
      if (url === "/api/system/status") return { status: 200, body: statusOk };
      if (url === "/api/auth/session") return { status: 200, body: { authenticated: false } };
      if (url === "/api/auth/login") {
        const body = JSON.parse(String(init?.body));
        logins.push({ body, headers: init?.headers });
        if (!body.otp) return { status: 401, body: { error: { code: "OTP_REQUIRED", message: "Enter the code" } } };
        return { status: 200, body: { authenticated: true, username: "carol", csrfToken: "t" } };
      }
      return { status: 404, body: {} };
    });
    const user = userEvent.setup();
    renderLogin();
    await user.type(await screen.findByLabelText("Username"), "carol");
    await user.type(screen.getByLabelText("Password"), "carol-pw");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    const otp = await screen.findByLabelText("Verification code");
    await waitFor(() => expect(otp).toHaveFocus());
    await user.type(otp, "12a3456");
    expect(otp).toHaveValue("123456");
    await user.click(screen.getByRole("button", { name: "Verify and sign in" }));

    await waitFor(() => expect(logins).toHaveLength(2));
    expect((logins[1] as { body: { otp: string; password: string } }).body).toMatchObject({ username: "carol", password: "carol-pw", otp: "123456" });
    // Mutating requests always carry the anti-CSRF header.
    expect((logins[0] as { headers: Record<string, string> }).headers["x-csrf-token"]).toBeTruthy();
  });

  it("shows DSM's error message on a wrong password", async () => {
    mockFetch((url) => {
      if (url === "/api/system/status") return { status: 200, body: statusOk };
      if (url === "/api/auth/session") return { status: 200, body: { authenticated: false } };
      return { status: 401, body: { error: { code: "INVALID_CREDENTIALS", message: "Incorrect username or password." } } };
    });
    const user = userEvent.setup();
    renderLogin();
    await user.type(await screen.findByLabelText("Username"), "alice");
    await user.type(screen.getByLabelText("Password"), "nope");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Incorrect username or password.");
  });

  it("disables sign-in and links to diagnostics when the NAS is unreachable", async () => {
    mockFetch((url) => {
      if (url === "/api/system/status") return { status: 200, body: { ...statusOk, dsm: { reachable: false, error: "refused" } } };
      return { status: 200, body: { authenticated: false } };
    });
    const user = userEvent.setup();
    renderLogin();
    expect(await screen.findByText("Can't reach your NAS")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Username"), "alice");
    await user.type(screen.getByLabelText("Password"), "x");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
    expect(screen.getByRole("link", { name: "See what's wrong" })).toHaveAttribute("href", "/setup");
  });
});
