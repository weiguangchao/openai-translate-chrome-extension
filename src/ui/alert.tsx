import { CircleCheck, CircleAlert, Info, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { t } from "../shared/i18n";

interface AlertMessage {
  kind: "success" | "error" | "info";
  text: string;
  detail?: string;
}
type Notice = AlertMessage & { id: number };

const ALERT_ICONS = {
  success: CircleCheck,
  error: CircleAlert,
  info: Info,
} as const;

const Alert = ({
  notice,
  onDismiss,
}: {
  notice: Notice;
  onDismiss: (id: number) => void;
}) => {
  const [closing, setClosing] = useState(false);
  const Icon = ALERT_ICONS[notice.kind];

  useEffect(() => {
    const timer = setTimeout(() => {
      setClosing(true);
    }, 5000);
    return () => {
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    const timer = closing
      ? setTimeout(() => {
          onDismiss(notice.id);
        }, 180)
      : undefined;
    return () => {
      clearTimeout(timer);
    };
  }, [closing, notice.id, onDismiss]);

  return createPortal(
    <div className="alert-layer">
      <div
        className={`settings-alert ${notice.kind}${closing ? " is-closing" : ""}`}
        role={notice.kind === "error" ? "alert" : "status"}
        aria-atomic="true"
      >
        <Icon size={19} className="alert-icon" aria-hidden />
        <div className="alert-content">
          <p>{notice.text}</p>
          {Boolean(notice.detail) && (
            <p className="alert-detail">{notice.detail}</p>
          )}
        </div>
        <button
          type="button"
          className="alert-close"
          aria-label={t(
            "关闭提示",
            "Dismiss notification",
            "關閉提示",
            "通知を閉じる"
          )}
          onClick={() => {
            setClosing(true);
          }}
        >
          <X size={16} aria-hidden />
        </button>
      </div>
    </div>,
    document.body
  );
};

export const useAlert = () => {
  const [notice, setNotice] = useState<Notice | null>(null);
  const nextId = useRef(0);
  const showAlert = useCallback((message: AlertMessage) => {
    nextId.current += 1;
    setNotice({ ...message, id: nextId.current });
  }, []);
  const dismiss = useCallback((id: number) => {
    setNotice((current) => (current?.id === id ? null : current));
  }, []);

  return {
    showAlert,
    alert: notice && (
      <Alert key={notice.id} notice={notice} onDismiss={dismiss} />
    ),
  };
};
