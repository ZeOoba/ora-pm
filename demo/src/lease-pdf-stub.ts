// Stands in for the PDF reader (unpdf). Lease intake sends a document to an outside service, which the trial
// version cannot do, so the reader would only add weight.
const refuse = (): never => { throw new Error('Reading lease PDFs is not part of the trial version') }
export const getDocumentProxy = refuse
export const extractText = refuse
export const getResolvedPDFJS = refuse
