import React from "react";
import type { KlankerInstance } from "../types/klanker";
import { ConnectDeviceModal } from "./ConnectDeviceModal";

interface NewKlankerModalProps {
  instance: KlankerInstance;
  isOpen: boolean;
  onClose: () => void;
  onConnected?: () => void;
}

/** Compatibility wrapper for the retired standalone hub-connect surface. */
export const NewKlankerModal: React.FC<NewKlankerModalProps> = ({ instance, isOpen, onClose, onConnected }) => (
  <ConnectDeviceModal instance={instance} isOpen={isOpen} initialMode="connect" onClose={onClose} onConnected={onConnected} />
);
