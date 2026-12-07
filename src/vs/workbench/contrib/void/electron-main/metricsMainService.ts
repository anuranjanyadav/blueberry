/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *
 *  Blueberry: usage analytics removed. This service keeps the same interface but
 *  never collects or sends anything; Blueberry makes no network calls of its own.
 *--------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { IMetricsService } from '../common/metricsService.js';

export class MetricsMainService extends Disposable implements IMetricsService {
	_serviceBrand: undefined;

	capture: IMetricsService['capture'] = () => { /* no-op: Blueberry is offline */ };

	setOptOut: IMetricsService['setOptOut'] = () => { /* no-op: nothing to opt out of */ };

	async getDebuggingProperties() {
		return { telemetry: 'disabled (Blueberry is fully offline)' };
	}
}
