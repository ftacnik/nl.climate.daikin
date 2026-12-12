'use strict';

const XMLHttpRequest = require('XMLHttpRequest').XMLHttpRequest;
const {
	DaikinAC,
} = require('daikin-controller');

const options = {
	logger: console.log,
}; // optional logger method to get debug logging

// The drivers read the airco replies by position. Not every WiFi adapter returns the same set of
// fields in the same order (e.g. ducted units with an older adapter omit "adv" before "stemp" and
// have no "f_dir"), so the replies are mapped by field name onto one fixed layout.
const CONTROL_LAYOUT = ['ret', 'pow', 'mode', 'adv', 'stemp', 'shum', 'dt1', 'dt2', 'dt3', 'dt4', 'dt5', 'dt7',
	'dh1', 'dh2', 'dh3', 'dh4', 'dh5', 'dh7', 'dhh', 'b_mode', 'b_stemp', 'b_shum', 'alert', 'f_rate', 'f_dir'];
const SENSOR_LAYOUT = ['ret', 'htemp', 'hhum', 'otemp', 'err', 'cmpfreq'];

function toLayout(response, layout) {
	return layout.map((field) => (response[field] === undefined ? '' : response[field]));
}
exports.toLayout = toLayout;
exports.CONTROL_LAYOUT = CONTROL_LAYOUT;
exports.SENSOR_LAYOUT = SENSOR_LAYOUT;

// an airco that does not answer within this time is reported as not reachable
const REQUEST_TIMEOUT = 5000;

// GET an info page from the airco, callback(error, response) where error is '404', 'parse' or
// 'offline' and response is an object with the fields of the reply
function requestInfo(ip_address, path, callback) {
	const xmlhttp = new XMLHttpRequest();
	let done = false;
	let timer = null;
	const finish = (error, response) => {
		if (done) return;
		done = true;
		clearTimeout(timer);
		callback(error, response);
	};
	timer = setTimeout(() => {
		finish('offline', `no answer within ${REQUEST_TIMEOUT / 1000} s`);
		try {
			xmlhttp.abort();
		} catch (err) {
			// nothing to abort
		}
	}, REQUEST_TIMEOUT);

	xmlhttp.open('GET', `http://${ip_address}${path}`, true);
	xmlhttp.onreadystatechange = function() {
		if (xmlhttp.status === 404) {
			finish('404');
			return;
		}
		if (xmlhttp.readyState !== 4) return;
		if (xmlhttp.status !== 200) {
			// no (valid) answer, e.g. connection refused or host unreachable
			finish('offline', `HTTP status ${xmlhttp.status} ${String(xmlhttp.statusText || '').slice(0, 80)}`.trim());
			return;
		}
		const response = (function(raw) {
			try {
				return JSON.parse(raw);
			} catch (err) {
				return false;
			}
		})(`{"${xmlhttp.responseText.replace(/=/g, '": "').replace(/,/g, '", "')}"}`);
		if (response) finish(null, response);
		else finish('parse');
	};
	xmlhttp.send();
}

exports.request_control = function(ip_address, callback) {
	console.log('exports.request_control');

	requestInfo(ip_address, '/aircon/get_control_info', (error, response) => {
		if (error) {
			console.log('Control error:', error, response || '');
			callback(`ctrlerr_${error}`, response); // for 'offline' the 2nd argument tells why
			return;
		}
		callback(toLayout(response, CONTROL_LAYOUT));
	});
};

exports.request_sensor = function(ip_address, callback) {
	console.log('exports.request_sensor');

	requestInfo(ip_address, '/aircon/get_sensor_info', (error, response) => {
		if (error) {
			console.log('Sensor error:', error);
			callback(`sensorerr_${error}`);
			return;
		}
		//console.log('raw sensor info: ', response);
		callback(toLayout(response, SENSOR_LAYOUT));
	});
};

// What the airco supports, used to hide controls that do nothing on this model.
// callback(null) when the airco could not be asked, otherwise callback({ fanDirection, specialModes, fanRates })
//   fanDirection: false when the model has no louvres (s_fdir=0), e.g. ducted units
//   specialModes: false when the adapter does not know /aircon/set_special_mode
//   fanRates: array of fan_rate ids the model really has, or null when unknown (show them all)
exports.request_features = function(ip_address, callback) {
	console.log('exports.request_features');

	requestInfo(ip_address, '/aircon/get_model_info', (error, model) => {
		if (error) {
			callback(null);
			return;
		}
		const features = {
			fanDirection: model.s_fdir !== '0',
			specialModes: true,
			fanRates: null,
		};
		if (model.frate_steps === '3') {
			features.fanRates = ['level1', 'level3', 'level5'];
			if (model.en_frate_auto === '1') features.fanRates.unshift('auto');
			if (model.en_frate_silent === '1') features.fanRates.splice(features.fanRates.indexOf('level1'), 0, 'quiet');
		}
		// without parameters a supported adapter answers "PARAM NG", an unsupported one adds "404 Not Found"
		requestInfo(ip_address, '/aircon/set_special_mode', (spError, spResponse) => {
			if (spError === '404') features.specialModes = false;
			if (!spError && spResponse && String(spResponse.msg || '').indexOf('404') !== -1) features.specialModes = false;
			callback(features);
		});
	});
};

// the airco can refuse a command (e.g. "PARAM NG"), make that visible in the log
function logSetResult(err) {
	if (err) console.log('setACControlInfo - command was not accepted by the airco:', err);
}

// send new control values, when the airco refuses them ("PARAM NG") try once more with retryValues
function setControlInfo(daikin, values, retryValues) {
	daikin.setACControlInfo(values, (err) => {
		if (err && retryValues && String(err).indexOf('Wrong Parameters') !== -1) {
			console.log('setACControlInfo - refused by the airco, retrying with:', JSON.stringify(retryValues));
			daikin.setACControlInfo(retryValues, logSetResult);
			return;
		}
		logSetResult(err);
	});
}

// POST new Mode settings to Airconditioner
exports.daikinModeControl = function(airco_mode, ip_address, options, demo_mode) {
	console.log('exports.daikinModeControl');

	let powerctrl = false;
	if (demo_mode === false) {
		powerctrl = true;
	}

	// var options = {'logger': console.log}; // optional logger method to get debug logging
	var daikin = new DaikinAC(ip_address, options, ((err) => {
		// daikin.currentCommonBasicInfo - contains automatically requested basic device data
		// daikin.currentACModelInfo - contains automatically requested device model data
		// modified DaikinAC.js so that currentACControlInfo is sent iso currentACModelInfo
		if (err) {
			console.log('exports.daikinModeControl - ERROR:', err);
			return;
		}

		switch (airco_mode) {
			case 'off':
				var setpow = false;
				// "power off" is not a mode...
				// daikin.setACControlInfo({"power":setpow}); // does not work for DRY (dehumid) mode
				// power, mode, targettemperature and targethumidity are mandatory parameters for mode changes!
				// Some units (e.g. ducted models) do not know mode 0 and answer "PARAM NG" to the default
				// values below, then keep running. When the airco reports a regular mode with a numeric
				// target temperature, power off with its current mode, temperature and humidity instead.
				var current = daikin.currentACControlInfo || {};
				var curMode = Number(current.mode);
				var curModeValid = Number.isInteger(curMode) && curMode >= 0 && curMode <= 7;
				var curTemp = Number(current.targetTemperature);
				var defaultOff = {
					power: setpow,
					mode: 0,
					targetTemperature: 21,
					targetHumidity: 40
				}; // default values assigned...
				if (curModeValid && curTemp >= 10 && curTemp <= 41) {
					var curHum = Number(current.targetHumidity);
					if (!(curHum >= 0 && curHum <= 50)) curHum = 0;
					setControlInfo(daikin, {
						power: setpow,
						mode: curMode,
						targetTemperature: curTemp,
						targetHumidity: curHum
					}, defaultOff);
					return;
				}
				// no numeric target temperature (fan / dry mode): try the defaults first, when refused
				// stay in the current mode
				setControlInfo(daikin, defaultOff, {
					power: setpow,
					mode: curModeValid && curMode !== 0 ? curMode : 1,
					targetTemperature: 21,
					targetHumidity: 0
				});
				return;

				// case "cooling":       var amode = 3; var setpow = powerctrl; // obsolete...
				//                      break;

			case 'cool':
				var amode = 3;
				var setpow = powerctrl; // standard for all models including Homekit
				break;

				// case "heating":       var amode = 4; var setpow = powerctrl; // obsolete...
				//                      break;

			case 'heat':
				var amode = 4;
				var setpow = powerctrl; // standard for all models including Homekit
				break;

			case 'auto':
				var amode = 0;
				var setpow = powerctrl;
				break;

			case 'auto1':
				var amode = 1;
				var setpow = powerctrl;
				break;

			case 'auto2':
				var amode = 7;
				var setpow = powerctrl;
				break;

			case 'dehumid':
				var amode = 2;
				var setpow = powerctrl;
				break;

			case 'fan':
				var amode = 6;
				var setpow = powerctrl;
				break;

			default:
				console.log('unrecognized mode !!, the airco will be powered off (& mode auto is selected) !!');
				var amode = 0;
				var setpow = false;
				break;
		}
		// dehumid and fan mode have no temperature setting assigned, however
		// we must make sure a target temperature is set when we change back to another mode
		let atemp = 21; // just in case targetTemperatureMode1 is not set between 10 - 45 degC
		if (daikin.currentACControlInfo.targetTemperatureMode1 >= 10 && daikin.currentACControlInfo.targetTemperatureMode1 <= 45) {
			atemp = daikin.currentACControlInfo.targetTemperatureMode1;
		}
		if (daikin.currentACControlInfo.targetTemperature >= 10 && daikin.currentACControlInfo.targetTemperature <= 45) {
			atemp = daikin.currentACControlInfo.targetTemperature;
		}
		let shum = 0; // just in case targetHumidityMode1 is not set between 0 - 50 %
		if (daikin.currentACControlInfo.targetHumidityMode1 >= 0 && daikin.currentACControlInfo.targetHumidityMode1 <= 50) {
			shum = daikin.currentACControlInfo.targetHumidityMode1;
		}
		if (daikin.currentACControlInfo.targetHumidity >= 0 && daikin.currentACControlInfo.targetHumidity <= 50) {
			shum = daikin.currentACControlInfo.targetHumidity;
		}
		// power, mode, targettemperature and targethumidity are mandatory parameters for mode changes!
		var modeValues = {
			power: setpow,
			mode: amode,
			targetTemperature: atemp,
			targetHumidity: shum
		};
		// in dry mode some units report no fan rate ("-"), which they refuse as a value for the
		// other modes: use the fan rate the airco remembers for the requested mode
		const validFanRate = (rate) => rate === 'A' || rate === 'B' || (typeof rate === 'number' && rate >= 3 && rate <= 7);
		if (!validFanRate(daikin.currentACControlInfo.fanRate)) {
			const rememberedFanRate = daikin.currentACControlInfo[`fanRateMode${amode === 0 ? 1 : amode}`];
			modeValues.fanRate = validFanRate(rememberedFanRate) ? rememberedFanRate : 'A';
		}
		// units that do not know auto mode 0 use mode 1 for auto
		var retryValues = (amode === 0) ? Object.assign({}, modeValues, { mode: 1 }) : null;
		setControlInfo(daikin, modeValues, retryValues);
	}));
};

// POST new Speacial Mode settings to Airconditioner
exports.daikinSpecialModeControl = function(special_mode, ip_address, options, advstate) {
	console.log('exports.daikinSpecialModeControl');

	var daikin = new DaikinAC(ip_address, options, ((err) => {
		// daikin.currentCommonBasicInfo - contains automatically requested basic device data
		// daikin.currentACModelInfo - contains automatically requested device model data
		// modified DaikinAC.js so that currentACControlInfo is sent iso currentACModelInfo
		if (err) {
			console.log('exports.daikinSpecialModeControl - ERROR:', err);
			return;
		}

		switch (special_mode) {
			case 'streamer':
				var SpecialModeState = advstate;
				var SpecialModeKind = "0";
				break;

			case 'powerful':
				var SpecialModeState = advstate;
				var SpecialModeKind = "1";
				break;

			case 'econo':
				var SpecialModeState = advstate;
				var SpecialModeKind = "2";
				break;

			default:
				console.log('Not a special mode, command discarded !!');
				return;
		}

		// state and kind are mandatory parameters for special mode changes!
		//console.log('Calling setACSpecialMode with these 2 arguments: state =', SpecialModeState, ' kind =', SpecialModeKind );
		daikin.setACSpecialMode({
			state: SpecialModeState,
			kind: SpecialModeKind
		});
	}));
};

// POST new Fan Rate settings to Airconditioner
exports.daikinFanRateControl = function(fan_rate, ip_address, options) {
	console.log('exports.daikinFanRateControl');

	var daikin = new DaikinAC(ip_address, options, ((err) => {
		if (err) {
			console.log('exports.daikinFanRateControl - ERROR:', err);
			return;
		}

		//console.log('Fanrate: ', fan_rate);
		switch (fan_rate) {
			case 'auto':
				var fanRate = 'A';
				break;

			case 'quiet':
				var fanRate = 'B';
				break;

			case 'level1':
				var fanRate = '3';
				break;

			case 'level2':
				var fanRate = '4';
				break;

			case 'level3':
				var fanRate = '5';
				break;

			case 'level4':
				var fanRate = '6';
				break;

			case 'level5':
				var fanRate = '7';
				break;

			default:
				console.log('unrecognized fan rate !!, auto selected !!');
				var fanRate = 'A';
				break;
		}
		daikin.setACControlInfo({
			fanRate: fanRate
		});
	}));
};


// POST new Fan Rate settings to Airconditioner
exports.daikinFanDirControl = function(fan_direction, ip_address, options) {
	console.log('exports.daikinFanDirControl');

	var daikin = new DaikinAC(ip_address, options, ((err) => {
		if (err) {
			console.log('exports.daikinFanDirControl - ERROR:', err);
			return;
		}

		//console.log('Fan direction: ', fan_direction);
		switch (fan_direction) {
			case 'stop':
				var fanDirection = '0';
				break;

			case 'vertical':
				var fanDirection = '1';
				break;

			case 'horizontal':
				var fanDirection = '2';
				break;

			case '3d':
				var fanDirection = '3';
				break;

			default:
				console.log('unrecognized fan direction !!, fan turned off !!');
				var fanDirection = '0';
				break;
		}
		daikin.setACControlInfo({
			fanDirection: fanDirection
		});
	}));
};


// POST new Temperature settings to Airconditioner
exports.daikinTempControl = function(atemp, ip_address, options) {
	console.log('exports.daikinTempControl');

	var daikin = new DaikinAC(ip_address, options, ((err) => {
		if (err) {
			console.log('exports.daikinTempControl - ERRROR:', err);
			return;
		}

		daikin.setACControlInfo({
			targetTemperature: atemp
		});
	}));
};

// POST new Temperature settings to Airconditioner
exports.daikinHumControl = function(ahum, ip_address, options) {
	console.log('exports.daikinHumControl');

	var daikin = new DaikinAC(ip_address, options, ((err) => {
		if (err) {
			console.log('exports.daikinHumControl - ERRROR:', err);
			return;
		}

		daikin.setACControlInfo({
			targetHumidity: ahum
		});
	}));
};

/*
//------- for reference

 get >> /aircon/get_control_info

 result:
{ ret: 'OK',
  pow: '0',
  mode: '4',
  adv: '',
  stemp: '25.0',
  shum: '0',
  dt1: '25.0',
  dt2: 'M',
  dt3: '25.0',
  dt4: '25.0',
  dt5: '25.0',
  dt7: '25.0',
  dh1: 'AUTO',
  dh2: '50',
  dh3: '0',
  dh4: '0',
  dh5: '0',
  dh7: 'AUTO',
  dhh: '50',
  b_mode: '4',
  b_stemp: '25.0',
  b_shum: '0',
  alert: '255',
  f_rate: 'A',
  f_dir: '0',
  b_f_rate: 'A',
  b_f_dir: '0',
  dfr1: '5',
  dfr2: '5',
  dfr3: '5',
  dfr4: 'A',
  dfr5: 'A',
  dfr6: '5',
  dfr7: '5',
  dfrh: '5',
  dfd1: '0',
  dfd2: '0',
  dfd3: '0',
  dfd4: '0',
  dfd5: '0',
  dfd6: '0',
  dfd7: '0',
  dfdh: '0' }

 get >> /aircon/get_sensor_info

 result:
{ ret: 'OK',
  htemp: '20.0',
  hhum: '-',
  otemp: '5.0',
  err: '0',
  cmpfreq: '0' }
*/
