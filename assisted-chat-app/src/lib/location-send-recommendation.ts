/**
 * Which way to send the location request, picked for the admin: WhatsApp
 * when there is a phone number (above all the number of the customer who is
 * calling now), else email, else copy. The main button sends this way and the
 * send sheet marks it as recommended, so the two always agree.
 */

export type LocationSendMethod = 'whatsapp' | 'sms' | 'email' | 'copy';

export interface LocationSendRecommendation {
  method: LocationSendMethod;
  /** The phone number came from the incoming call now on the line. */
  phoneFromCall: boolean;
  /** One line for the recommended option in the sheet. */
  note: string;
}

export function recommendLocationSend(input: {
  phone: string;
  email: string;
  /** draft.incomingCallSource: cleared by the draft as soon as the phone is changed. */
  incomingCallPhone: string | null | undefined;
}): LocationSendRecommendation {
  const phone = input.phone.trim();
  if (phone) {
    const phoneFromCall = Boolean(input.incomingCallPhone && input.incomingCallPhone.trim());
    return {
      method: 'whatsapp',
      phoneFromCall,
      note: phoneFromCall
        ? "Caller's number is filled in: opens WhatsApp to them, ready to send."
        : 'Opens WhatsApp to this number, ready to send.',
    };
  }
  if (input.email.trim()) {
    return { method: 'email', phoneFromCall: false, note: 'No phone number: sends the request to the customer email.' };
  }
  return { method: 'copy', phoneFromCall: false, note: 'No phone or email: copy the message and paste it anywhere.' };
}
