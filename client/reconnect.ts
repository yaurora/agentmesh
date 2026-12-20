import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";

// Paseo subscribes again only when the input changes. Never infer freshness from a retry.
export function useRetryClosed(status: string, generation: number, setGeneration: Dispatch<SetStateAction<number>>) {
  const failures = useRef(0);
  useEffect(() => {
    if (status === "live") failures.current = 0;
    if (status !== "error" && status !== "closed") return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(failures.current++, 5));
    const timer = setTimeout(() => setGeneration(n => n + 1), delay);
    return () => clearTimeout(timer);
  }, [status, generation, setGeneration]);
  return () => setGeneration(n => n + 1);
}
