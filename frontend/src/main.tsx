import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "./api/client";
import { AuthProvider } from "./lib/auth";
import { ActivityProvider } from "./lib/activity";
import { App } from "./App";
import "./index.css";
import { blockPageZoom } from "./lib/mobile";

blockPageZoom();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Permissions can change in DSM at any time, so listings are refetched
      // rather than cached for long. Auth/permission errors are never retried.
      staleTime: 15_000,
      retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
      refetchOnWindowFocus: true,
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <ActivityProvider>
            <App />
          </ActivityProvider>
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
