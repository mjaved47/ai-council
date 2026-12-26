// Average of the readings from a DS18B20 temperature sensor, in degrees C.
export function averageTemperature(readings) {
  let sum = 0;
  for (const value of readings) sum += value;
  return sum / readings.length;
}
