// Self-hosted WalletConnect bundle for simpleperps.com (rebuild: see vendor/README.md)
export { EthereumProvider } from '@walletconnect/ethereum-provider';
import qrcode from 'qrcode-generator';
export const qrSvg = (text, cell = 6) => { const q = qrcode(0, 'M'); q.addData(text); q.make(); return q.createSvgTag({ cellSize: cell, margin: 2, scalable: true }); };
