/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *
 *  Blueberry: update checks removed. Blueberry never contacts a server to look for
 *  updates; new versions are installed by downloading a new release manually.
 *--------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { IVoidUpdateService } from '../common/voidUpdateService.js';
import { VoidCheckUpdateRespose } from '../common/voidUpdateServiceTypes.js';

export class VoidMainUpdateService extends Disposable implements IVoidUpdateService {
	_serviceBrand: undefined;

	async check(explicit: boolean): Promise<VoidCheckUpdateRespose> {
		return {
			message: explicit ? 'Blueberry works offline and does not check for updates. To upgrade, download a new release from the Blueberry GitHub page.' : null,
		} as const;
	}
}
