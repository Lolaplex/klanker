import React from "react";
import type { KlankerInstance } from "../types/klanker";
import { ConnectDeviceModal, PairMintedBlock } from "./ConnectDeviceModal";

interface PairModalProps {
  instance: KlankerInstance;
  onClose: () => void;
}

export { PairMintedBlock };

/** Compatibility wrapper for the retired standalone mint surface. */
export const PairModal: React.FC<PairModalProps> = ({ instance, onClose }) => (
  <ConnectDeviceModal instance={instance} initialMode="add" onClose={onClose} />
);
