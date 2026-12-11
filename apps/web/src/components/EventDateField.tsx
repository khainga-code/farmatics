import { toDateOnly } from '@farmatics/shared';
import { Field } from './ui.js';

/**
 * The day an event happened, defaulting to today.
 *
 * Farm work is often recorded after the fact, so each entry can be back-dated.
 * Future dates are refused because the app derives day counts, reminders and
 * vaccination timing from when an event happened.
 */
export function EventDateField({
  value,
  onChange,
  label = 'Date',
  hint,
  required,
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  hint?: string;
  required?: boolean;
}) {
  return (
    <Field
      label={label}
      type="date"
      value={value}
      max={toDateOnly(new Date())}
      onChange={(event) => onChange(event.target.value)}
      hint={hint ?? 'Change this to record work done on an earlier day.'}
      required={required}
    />
  );
}
