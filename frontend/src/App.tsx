import { Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "./lib/auth";
import { LoginPage } from "./pages/LoginPage";
import { SetupPage } from "./pages/SetupPage";
import { BrowserPage } from "./pages/BrowserPage";

export function App() {
  const { status } = useAuth();
  if (status === "loading") return <Splash />;
  return (
    <Routes>
      <Route path="/setup" element={<SetupPage />} />
      <Route path="/login" element={status === "authenticated" ? <Navigate to="/browse" replace /> : <LoginPage />} />
      <Route path="/browse" element={status === "authenticated" ? <BrowserPage /> : <Navigate to="/login" replace />} />
      {/* Old links that carried a folder path in the URL: drop the path. */}
      <Route path="/browse/*" element={<Navigate to="/browse" replace />} />
      <Route path="*" element={<Navigate to={status === "authenticated" ? "/browse" : "/login"} replace />} />
    </Routes>
  );
}

function Splash() {
  return (
    <div className="flex h-full items-center justify-center" aria-busy="true" aria-label="Loading">
      <div className="h-1 w-24 overflow-hidden rounded-full bg-surface-2">
        <div className="skeleton h-full w-full" />
      </div>
    </div>
  );
}
