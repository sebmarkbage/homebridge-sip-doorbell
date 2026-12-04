// Forked from @vexyl.ai/sip 1.0.4 (https://github.com/vexyl-ai/sip),
// which is itself a fork of sip.js (https://github.com/kirm/sip.js).
//
// Copyright (c) 2010 Kirill Mikhailov (kirill.mikhailov@gmail.com)
// Portions copyright (c) Vexyl AI (https://vexyl.ai) and contributors
//
// Released under the MIT License. See LICENSE in this directory.

// Type shim for `@vexyl.ai/sip/dialog` — all types live in index.d.ts
import { dialog } from './index';

export { Dialog } from './index';
export type DialogOptions = dialog.DialogOptions;
export type AcceptOptions = dialog.AcceptOptions;
export type DialogStats = dialog.DialogStats;
